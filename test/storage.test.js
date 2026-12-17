import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { openStateDatabase } from "../scripts/state-db.js";

const makeStore = async () => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-test-"));
  const file = join(directory, "kakeibo.sqlite");
  return { directory, file, store: openStateDatabase(file, join(directory, "backups")) };
};

test("初回だけseedし、支出・給与・資産・編集・削除を再読込できる", async () => {
  const { file, store } = await makeStore();
  const state = store.read().state;
  assert.equal(state.expenses.length, 0);
  state.expenses.push({ id: "new", targetMonth: "2026-06", amount: 1000 });
  state.salaries.push({ id: "salary", targetMonth: "2026-06", memberId: "member_a", amount: 300000 });
  state.assetAccounts.push({ id: "asset", memberId: "member_a", type: "現金", balance: 500000 });
  state.assetSnapshots.push({ id: "snapshot", accountId: "asset", balance: 500000, totalBalance: 500000 });
  store.save(state);
  state.expenses.at(-1).amount = 1200;
  state.expenses[0].deletedAt = new Date().toISOString();
  store.save(state);
  store.db.close();
  const reopened = openStateDatabase(file);
  assert.equal(reopened.read().state.expenses.at(-1).amount, 1200);
  assert.ok(reopened.read().state.expenses[0].deletedAt);
  assert.equal(reopened.read().state.salaries[0].amount, 300000);
  assert.equal(reopened.read().state.assetAccounts[0].balance, 500000);
  reopened.db.close();
});

test("不正stateと破損JSONで既存データを上書きしない", async () => {
  const { file, store } = await makeStore();
  const before = store.read().state;
  assert.throws(() => store.save({ months: [] }), /expensesは配列/);
  assert.equal(store.read().state.expenses.length, before.expenses.length);
  store.db.prepare("UPDATE app_state SET data = ? WHERE id = 1").run("{");
  assert.throws(() => store.read(), /JSONが壊れています/);
  store.db.close();
  assert.throws(() => openStateDatabase(file).read(), /JSONが壊れています/);
});

test("壊れたSQLiteファイルを初期化しない", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-corrupt-"));
  const file = join(directory, "broken.sqlite");
  await writeFile(file, "not sqlite");
  assert.throws(() => openStateDatabase(file), /database|file is not a database/i);
  assert.equal(await readFile(file, "utf8"), "not sqlite");
});

test("既存の空DBはseedせず、バックアップを10世代に制限する", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-empty-"));
  const file = join(directory, "empty.sqlite");
  new Database(file).close();
  const empty = openStateDatabase(file);
  assert.throws(() => empty.read(), /保存データがありません/);
  empty.db.close();

  const seeded = openStateDatabase(join(directory, "seeded.sqlite"), join(directory, "backups"));
  const state = seeded.read().state;
  for (let index = 0; index < 12; index += 1) {
    state.selectedMonth = `2026-${String(index + 1).padStart(2, "0")}`;
    seeded.save(state, "expense-created");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal((await readdir(join(directory, "backups"))).length, 10);
  seeded.db.close();
});

test("登録操作だけが保存後stateの自動バックアップを1件作る", async () => {
  const { directory, store } = await makeStore();
  const expenseState = store.read().state;
  expenseState.expenses.push({ id: "backup-expense", targetMonth: expenseState.selectedMonth, amount: 1234 });
  const expenseResult = store.save(expenseState, "expense-created");
  assert.equal(expenseResult.backup.ok, true);
  let names = await readdir(join(directory, "backups"));
  assert.equal(names.length, 1);
  assert.match(names[0], /-expense-created\.json$/);
  assert.equal(JSON.parse(await readFile(join(directory, "backups", names[0]), "utf8")).expenses.at(-1).id, "backup-expense");

  const edited = structuredClone(expenseState);
  edited.expenses.at(-1).amount = 4321;
  store.save(edited);
  assert.equal((await readdir(join(directory, "backups"))).length, 1);
  edited.expenses.at(-1).deletedAt = new Date().toISOString();
  store.save(edited);
  assert.equal((await readdir(join(directory, "backups"))).length, 1);

  edited.assetAccounts.push({ id: "backup-asset", memberId: "member_a", type: "現金", balance: 500000 });
  const assetResult = store.save(edited, "asset-created");
  assert.equal(assetResult.backup.ok, true);
  names = await readdir(join(directory, "backups"));
  assert.equal(names.length, 2);
  const assetBackup = names.find((name) => name.endsWith("-asset-created.json"));
  assert.equal(JSON.parse(await readFile(join(directory, "backups", assetBackup), "utf8")).assetAccounts.at(-1).id, "backup-asset");
  edited.assetAccounts.at(-1).balance = 600000;
  store.save(edited);
  edited.assetAccounts.at(-1).deletedAt = new Date().toISOString();
  store.save(edited);
  assert.equal((await readdir(join(directory, "backups"))).length, 2);
  store.db.close();
  const reopened = openStateDatabase(join(directory, "kakeibo.sqlite"), join(directory, "backups"));
  assert.equal((await readdir(join(directory, "backups"))).length, 2);
  reopened.db.close();
});

test("自動世代削除は自動ファイルだけを直近10件に制限する", async () => {
  const { directory, store } = await makeStore();
  await mkdir(join(directory, "backups"));
  await writeFile(join(directory, "backups", "manual-keep.json"), "{}");
  const state = store.read().state;
  for (let index = 0; index < 11; index += 1) {
    state.expenses.push({ id: `auto-${index}`, targetMonth: state.selectedMonth, amount: index + 1 });
    store.save(state, index % 2 ? "asset-created" : "expense-created");
  }
  const names = await readdir(join(directory, "backups"));
  assert.equal(names.filter((name) => name !== "manual-keep.json").length, 10);
  assert.ok(names.includes("manual-keep.json"));
  const storedCounts = await Promise.all(store.listBackups().filter((item) => item.kind === "auto")
    .map(async (item) => {
      const state = JSON.parse(await readFile(join(directory, "backups", item.fileName), "utf8"));
      return state.expenses.filter((expense) => expense.id.startsWith("auto-")).length;
    }));
  assert.deepEqual(storedCounts.toSorted((a, b) => a - b), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  store.db.close();
});

test("バックアップ失敗時は既存stateを保持する", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-backup-error-"));
  const blocked = join(directory, "not-a-directory");
  const store = openStateDatabase(join(directory, "state.sqlite"), blocked);
  const before = store.read().state;
  await writeFile(blocked, "x");
  const changed = structuredClone(before);
  changed.selectedMonth = "2026-12";
  const result = store.save(changed, "asset-created");
  assert.equal(result.backup.ok, false);
  const stored = JSON.parse(store.db.prepare("SELECT data FROM app_state WHERE id = 1").get().data);
  assert.deepEqual(stored, changed);
  store.db.close();
});
