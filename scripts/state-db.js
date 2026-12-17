import Database from "better-sqlite3";
import { existsSync, lstatSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { diffStates } from "./change-log.js";
import { validateExpense } from "../js/domain.js";
import { applyAssetTypeMigration, applyCategorySplit, seedState, validateState } from "../js/store.js";

const BACKUP_LIMIT = 10;
const RECENT_VERSION_LIMIT = 20;
const CHANGE_LOG_LIMIT = 5000;
const CHANGE_LOG_BULK = 300;
const ACTOR_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BACKUP_OPERATIONS = new Set(["expense-created", "asset-created"]);
const JSON_RESTORE = "json-restored";
const AUTO_BACKUP_PATTERN = /^\d{8}-\d{6}-(expense-created|asset-created)(?:-\d+)?\.json$/;
const MANUAL_BACKUP_PATTERN = /^\d{8}-\d{6}-manual(?:-\d+)?\.json$/;
const PRE_RESTORE_PATTERN = /^\d{8}-\d{6}-pre-restore(?:-\d+)?\.json$/;
const LEGACY_MANUAL_PATTERN = /^manual-.+\.json$/;
const initialState = () => applyAssetTypeMigration(applyCategorySplit(seedState()));
const MISSING = Symbol("missing");
const clone = (value) => value === MISSING ? MISSING : structuredClone(value);
const same = (left, right) => isDeepStrictEqual(left, right);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nextUpdatedAt = (previous) => {
  const candidate = new Date().toISOString();
  if (!previous || candidate > previous) return candidate;
  const parsed = Date.parse(previous);
  return Number.isFinite(parsed) ? new Date(parsed + 1).toISOString() : candidate;
};

function mergeValues(base, local, remote, path) {
  if (same(local, remote)) return clone(local);
  if (same(base, local)) return clone(remote);
  if (same(base, remote)) return clone(local);
  if (local === MISSING || remote === MISSING) throw new Error(`同時更新が競合しました（${path}）`);
  if (Array.isArray(base) && Array.isArray(local) && Array.isArray(remote)) {
    const keyed = [base, local, remote].every((items) => items.every((item) => isRecord(item) && typeof item.id === "string"));
    if (!keyed) throw new Error(`同時更新が競合しました（${path}）`);
    const maps = [base, local, remote].map((items) => new Map(items.map((item) => [item.id, item])));
    const ids = [...new Set([...remote, ...local, ...base].map((item) => item.id))];
    return ids.map((id) => mergeValues(maps[0].get(id) ?? MISSING, maps[1].get(id) ?? MISSING, maps[2].get(id) ?? MISSING, `${path}.${id}`))
      .filter((item) => item !== MISSING);
  }
  if (isRecord(base) && isRecord(local) && isRecord(remote)) {
    const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
    const valueAt = (object, key) => Object.hasOwn(object, key) ? object[key] : MISSING;
    return Object.fromEntries([...keys].map((key) => [key, mergeValues(valueAt(base, key), valueAt(local, key), valueAt(remote, key), `${path}.${key}`)])
      .filter(([, value]) => value !== MISSING));
  }
  throw new Error(`同時更新が競合しました（${path}）`);
}

export function mergeStates(base, local, remote) {
  try {
    const merged = mergeValues(base, local, remote, "state");
    for (const [collection, keyOf] of [
      ["months", (month) => month.key],
      ["salaries", (salary) => salary.targetMonth && salary.memberId && JSON.stringify([salary.targetMonth, salary.memberId])],
      ["expenses", (expense) => !expense.deletedAt && expense.recurringExpenseId && JSON.stringify([expense.targetMonth, expense.recurringExpenseId])]
    ]) {
      const counts = (state) => {
        const output = new Map();
        for (const item of state[collection] || []) {
          const key = keyOf(item);
          if (key) output.set(key, (output.get(key) || 0) + 1);
        }
        return output;
      };
      const localCounts = counts(local);
      const remoteCounts = counts(remote);
      for (const [key, count] of counts(merged)) {
        if (count > Math.max(1, localCounts.get(key) || 0, remoteCounts.get(key) || 0)) {
          throw new Error(`同時更新で同じ月・給与・固定費が重複します（${collection}）`);
        }
      }
    }
    return merged;
  }
  catch (error) {
    error.code = "STATE_CONFLICT";
    error.status = 409;
    throw error;
  }
}

export function openStateDatabase(file, backupDirectory = join(dirname(file), "backups")) {
  const dbFile = resolve(file);
  const existed = existsSync(dbFile);
  mkdirSync(dirname(dbFile), { recursive: true });
  const db = new Database(dbFile);
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, updated_at TEXT NOT NULL)");
  // 支出と一緒に受付IDを保存し、応答が届かなかった場合の再送で二重に追加しない。復元時は復元後の支出一覧と揃える。
  db.exec("CREATE TABLE IF NOT EXISTS expense_receipts (id TEXT PRIMARY KEY)");
  const findExpenseReceipt = db.prepare("SELECT id FROM expense_receipts WHERE id = ?");
  const recordExpenseReceipt = db.prepare("INSERT OR IGNORE INTO expense_receipts (id) VALUES (?)");
  const clearExpenseReceipts = db.prepare("DELETE FROM expense_receipts");
  const syncExpenseReceipts = (expenses) => {
    clearExpenseReceipts.run();
    for (const item of expenses || []) {
      if (typeof item?.id === "string") recordExpenseReceipt.run(item.id);
    }
  };
  // 変更履歴（誰が・いつ・何を）。家計簿の本体とは別に持つので、バックアップから戻しても履歴は残る
  db.exec(`CREATE TABLE IF NOT EXISTS change_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT, device TEXT,
    area TEXT NOT NULL, action TEXT NOT NULL, record_id TEXT, label TEXT NOT NULL, changes TEXT NOT NULL
  )`);
  const insertChange = db.prepare("INSERT INTO change_log (at, actor, device, area, action, record_id, label, changes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const trimChanges = db.prepare("DELETE FROM change_log WHERE id <= (SELECT MAX(id) FROM change_log) - ?");
  const cleanMeta = (meta = {}) => ({
    actor: ACTOR_PATTERN.test(String(meta.actor || "")) ? meta.actor : null,
    device: ACTOR_PATTERN.test(String(meta.device || "")) ? meta.device : null
  });
  const logChanges = (entries, meta, at) => {
    const { actor, device } = cleanMeta(meta);
    // 一度に大量に変わったとき（取り込みなど）は1件にまとめる
    const rows = entries.length > CHANGE_LOG_BULK
      ? [{ area: "まとめて変更", action: "update", recordId: null, label: `${entries.length}件の変更`, changes: [] }]
      : entries;
    for (const entry of rows) insertChange.run(at, actor, device, entry.area, entry.action, entry.recordId, entry.label, JSON.stringify(entry.changes));
    if (rows.length) trimChanges.run(CHANGE_LOG_LIMIT);
  };

  if (!existed) {
    const state = initialState();
    validateState(state);
    db.transaction(() => {
      db.prepare("INSERT INTO app_state (id, data, updated_at) VALUES (1, ?, ?)")
        .run(JSON.stringify(state), new Date().toISOString());
    })();
  }

  const selectState = db.prepare("SELECT data, updated_at FROM app_state WHERE id = 1");
  // 端末に渡した版を少しだけ覚えておく。保存が競合したとき、端末から「元の状態」を送ってもらわずに
  // 3-way マージできるので、スマホからの送信量がほぼ半分になる
  const recentVersions = new Map();
  const rememberVersion = (updatedAt, data) => {
    if (!updatedAt || typeof data !== "string") return;
    recentVersions.delete(updatedAt);
    recentVersions.set(updatedAt, data);
    while (recentVersions.size > RECENT_VERSION_LIMIT) recentVersions.delete(recentVersions.keys().next().value);
  };
  const row = () => {
    const current = selectState.get();
    if (current) rememberVersion(current.updated_at, current.data);
    return current;
  };

  const writeBackup = (state, kind) => {
    mkdirSync(backupDirectory, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
    const base = `${stamp}-${kind}`;
    let name = `${base}.json`;
    let suffix = 0;
    while (existsSync(join(backupDirectory, name))) name = `${base}-${++suffix}.json`;
    writeFileSync(join(backupDirectory, name), `${JSON.stringify(state, null, 2)}\n`, { flag: "wx" });
    return name;
  };

  let backupCache = new Map();
  const backupEntries = () => {
    if (!existsSync(backupDirectory) || !statSync(backupDirectory).isDirectory()) return [];
    const nextCache = new Map();
    const entries = readdirSync(backupDirectory).flatMap((name) => {
      if (!name.endsWith(".json")) return [];
      const file = join(backupDirectory, name);
      let stamp;
      try {
        const stat = lstatSync(file);
        if (!stat.isFile()) return [];
        stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        const cached = backupCache.get(name);
        if (cached?.stamp === stamp) {
          nextCache.set(name, cached);
          return cached.entries;
        }
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object") delete parsed.exportedAt;
        validateState(parsed);
        const auto = name.match(AUTO_BACKUP_PATTERN);
        const manual = MANUAL_BACKUP_PATTERN.test(name) || LEGACY_MANUAL_PATTERN.test(name);
        const preRestore = PRE_RESTORE_PATTERN.test(name);
        const kind = auto ? "auto" : manual ? "manual" : preRestore ? "pre-restore" : "legacy";
        const entries = [{
          fileName: name,
          createdAt: stat.mtime.toISOString(),
          kind,
          operation: auto?.[1] || (manual ? "manual" : preRestore ? "pre-restore" : null)
        }];
        nextCache.set(name, { stamp, entries });
        return entries;
      } catch {
        if (stamp) nextCache.set(name, { stamp, entries: [] });
        return [];
      }
    });
    backupCache = nextCache;
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt)
      || (Number(b.fileName.match(/-(\d+)\.json$/)?.[1]) || 0) - (Number(a.fileName.match(/-(\d+)\.json$/)?.[1]) || 0));
  };

  const storageInfo = () => {
    const entries = backupEntries();
    const latestEntry = entries[0];
    const auto = entries.filter((item) => item.kind === "auto");
    return {
      lastBackupAt: latestEntry?.createdAt || null,
      lastBackupOperation: latestEntry?.operation || null,
      lastAutoBackupAt: auto[0]?.createdAt || null,
      lastAutoBackupOperation: auto[0]?.operation || null,
      autoBackupCount: auto.length,
      manualBackupCount: entries.filter((item) => item.kind === "manual").length,
      backupDirectory: resolve(backupDirectory)
    };
  };

  const read = () => {
    const current = row();
    if (!current) throw new Error("DBに保存データがありません");
    let state;
    try { state = JSON.parse(current.data); }
    catch { throw new Error("DB内のJSONが壊れています"); }
    validateState(state);
    return {
      state,
      updatedAt: current.updated_at,
      ...storageInfo()
    };
  };

  const save = (state, operation = null, expectedUpdatedAt = null, baseState = null, meta = {}, expenseId = null) => {
    validateState(state);
    const restoring = operation === JSON_RESTORE;
    if (operation !== null && !restoring && !BACKUP_OPERATIONS.has(operation)) throw new Error("不正なバックアップ操作です");
    const current = row();
    if (!current) throw new Error("保存先に家計簿のデータがありません");
    let savedState = state;
    let merged = false;
    let writeExpectedUpdatedAt = expectedUpdatedAt;
    if (expectedUpdatedAt && current.updated_at !== expectedUpdatedAt) {
      if (!baseState && !restoring && recentVersions.has(expectedUpdatedAt)) {
        try { baseState = JSON.parse(String(recentVersions.get(expectedUpdatedAt))); } catch { baseState = null; }
      }
      if (!baseState && !restoring) {
        // サーバーを再起動した直後などで元の版を覚えていない。端末に元の状態を付けて送り直してもらう
        const error = new Error("元の状態を付けて送り直してください");
        error.code = "BASE_REQUIRED";
        error.status = 409;
        throw error;
      }
      if (!baseState || restoring) {
        const error = new Error("別の端末で先に更新されました。最新データを再取得して確認してください");
        error.code = "STATE_CONFLICT";
        error.status = 409;
        throw error;
      }
      let remoteState;
      try { remoteState = JSON.parse(current.data); }
      catch { throw new Error("DB内のJSONが壊れています"); }
      savedState = mergeStates(baseState, state, remoteState);
      validateState(savedState);
      merged = true;
      writeExpectedUpdatedAt = current.updated_at;
    }
    const updatedAt = nextUpdatedAt(current.updated_at);
    db.transaction(() => {
      if (restoring) writeBackup(JSON.parse(current.data), "pre-restore");
      const statement = writeExpectedUpdatedAt
        ? db.prepare("UPDATE app_state SET data = ?, updated_at = ? WHERE id = 1 AND updated_at = ?")
        : db.prepare("UPDATE app_state SET data = ?, updated_at = ? WHERE id = 1");
      const data = JSON.stringify(savedState);
      const result = writeExpectedUpdatedAt
        ? statement.run(data, updatedAt, writeExpectedUpdatedAt)
        : statement.run(data, updatedAt);
      if (result.changes !== 1) {
        const error = new Error("別の端末で先に更新されました。最新データを再取得して確認してください");
        error.code = "STATE_CONFLICT";
        error.status = 409;
        throw error;
      }
      let previousState = null;
      try { previousState = JSON.parse(current.data); } catch { /* 壊れた旧データは比較しない */ }
      if (restoring) {
        syncExpenseReceipts(savedState.expenses);
        logChanges([{ area: "バックアップ", action: "restore", recordId: null, label: "JSONファイルから復元", changes: [] }], meta, updatedAt);
      }
      else if (previousState) logChanges(diffStates(previousState, savedState), meta, updatedAt);
      if (expenseId) recordExpenseReceipt.run(expenseId);
      rememberVersion(updatedAt, data);
    })();
    let backup = { ok: false, operation: null, error: null };
    if (BACKUP_OPERATIONS.has(operation)) {
      try {
        const name = writeBackup(savedState, operation);
        const older = backupEntries().filter((item) => item.kind === "auto" && item.fileName !== name);
        older.slice(BACKUP_LIMIT - 1).forEach((item) => unlinkSync(join(backupDirectory, item.fileName)));
        backup = { ok: true, operation, fileName: name, error: null };
      } catch (error) {
        backup = { ok: false, operation, error: error.message };
      }
    }
    return { state: savedState, updatedAt, merged, ...storageInfo(), backup };
  };

  const addExpense = (input, meta) => {
    const reject = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
    const validDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
    if (typeof input?.id !== "string" || !/^expense_[\w-]{1,64}$/.test(input.id)) reject("支出の受付IDが不正です");
    const { id, paymentDate, targetMonth, payerId, categoryId, expenseType, amount, description, memo, createdAt } = input;
    if (findExpenseReceipt.get(id)) return { id };
    const { state, updatedAt } = read();
    if (state.expenses.some((expense) => expense.id === id)) return { id };
    if (!validDate(paymentDate) || typeof targetMonth !== "string" || !validDate(`${targetMonth}-01`)
        || !Number.isFinite(amount) || typeof description !== "string" || typeof memo !== "string") reject("支出の入力内容を確認してください");
    const month = state.months.find((entry) => entry.key === targetMonth);
    if (!month) reject(`${targetMonth}の家計簿を開始すると送信できます`, 409);
    if (!state.members.some((entry) => entry.id === payerId) || !state.categories.some((entry) => entry.id === categoryId)) {
      reject("支払った人またはカテゴリが見つかりません", 409);
    }
    const now = new Date().toISOString();
    const expense = { id, householdMonthId: month.id, paymentDate, targetMonth, payerId, categoryId, expenseType,
      amount, description, memo, includeInSettlement: expenseType === "shared", recurringExpenseId: null,
      createdAt: typeof createdAt === "string" && Number.isFinite(Date.parse(createdAt)) ? new Date(createdAt).toISOString() : now,
      updatedAt: now, deletedAt: null };
    if (input.currency !== undefined) {
      const { currency, foreignAmount, exchangeRate, rateEstimated } = input;
      if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) || currency === "JPY"
          || !Number.isFinite(foreignAmount) || foreignAmount === 0 || !Number.isSafeInteger(amount)
          || (exchangeRate === null ? amount !== 0 : !Number.isFinite(exchangeRate) || exchangeRate <= 0
            || Math.sign(amount) !== Math.sign(foreignAmount))) reject("外貨の入力内容を確認してください");
      Object.assign(expense, { currency, foreignAmount, exchangeRate, rateEstimated: Boolean(exchangeRate && rateEstimated) });
      if (exchangeRate && !expense.rateEstimated) state.settings.lastExchangeRates = { ...state.settings.lastExchangeRates, [currency]: exchangeRate };
    }
    const errors = validateExpense(expense);
    if (errors.length) reject(errors.join(" / "));
    state.expenses.push(expense);
    state.settings.lastPayerId = payerId;
    const result = save(state, "expense-created", updatedAt, null, meta, id);
    return { id, backupOk: result.backup.ok };
  };

  const createManualBackup = () => {
    const { state } = read();
    const fileName = writeBackup(state, "manual");
    return { fileName, ...storageInfo() };
  };

  const listBackups = () => backupEntries();

  const listChanges = ({ before = null, limit = 50 } = {}) => {
    const size = Math.trunc(Math.min(Math.max(Number(limit) || 50, 1), 200));
    const rows = Number.isInteger(before) && before > 0
      ? db.prepare("SELECT * FROM change_log WHERE id < ? ORDER BY id DESC LIMIT ?").all(before, size + 1)
      : db.prepare("SELECT * FROM change_log ORDER BY id DESC LIMIT ?").all(size + 1);
    return {
      entries: rows.slice(0, size).map((row) => ({
        id: row.id, at: row.at, actor: row.actor, device: row.device, area: row.area, action: row.action,
        recordId: row.record_id, label: row.label, changes: JSON.parse(row.changes)
      })),
      hasMore: rows.length > size
    };
  };

  const restore = (fileName, meta = {}) => {
    if (typeof fileName !== "string" || fileName !== fileName.split(/[\\/]/).pop() || !fileName.endsWith(".json")) {
      throw new Error("不正なバックアップファイルです");
    }
    const file = join(backupDirectory, fileName);
    const root = resolve(backupDirectory);
    if (resolve(file) !== resolve(join(root, fileName))) {
      throw new Error("バックアップ先の外側は読み込めません");
    }
    const fileStat = lstatSync(file);
    if (!fileStat.isFile()) throw new Error("バックアップファイルを読み込めません");
    let restored;
    try {
      restored = JSON.parse(readFileSync(file, "utf8"));
      if (restored && typeof restored === "object") delete restored.exportedAt;
    }
    catch { throw new Error("バックアップJSONを解析できません"); }
    validateState(restored);
    const current = read();
    writeBackup(current.state, "pre-restore");
    const updatedAt = nextUpdatedAt(current.updatedAt);
    db.transaction(() => {
      const result = db.prepare("UPDATE app_state SET data = ?, updated_at = ? WHERE id = 1")
        .run(JSON.stringify(restored), updatedAt);
      if (result.changes !== 1) throw new Error("保存先に家計簿のデータがありません");
      if (row().data !== JSON.stringify(restored)) throw new Error("復元後のデータを確認できませんでした");
      syncExpenseReceipts(restored.expenses);
      logChanges([{ area: "バックアップ", action: "restore", recordId: fileName, label: `${fileName} から復元`, changes: [] }], meta, updatedAt);
    })();
    return { ...storageInfo(), fileName };
  };

  return { db, dbFile, backupDirectory: resolve(backupDirectory), read, save, addExpense, createManualBackup, listBackups, restore, listChanges };
}
