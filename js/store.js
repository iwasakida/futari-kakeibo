// @ts-check
import { DEFAULT_CATEGORIES, uid } from "./domain.js";
const WORKFLOW_VERSION = 2;
const CATEGORY_MIGRATION_VERSION = 3;
const ASSET_TYPE_MIGRATION_VERSION = 1;

export function seedState() {
  const now = new Date().toISOString();
  const members = [
    { id: "member_a", name: "A", shortName: "A", displayOrder: 1, isActive: true, share: 1 },
    { id: "member_b", name: "B", shortName: "B", displayOrder: 2, isActive: true, share: 1 }
  ];
  return {
    version: 1,
    selectedMonth: now.slice(0, 7),
    members,
    categories: DEFAULT_CATEGORIES.map((name, index) => ({
      id: `category_${index + 1}`, name, displayOrder: index + 1, isActive: true, createdAt: now, updatedAt: now
    })),
    months: [],
    expenses: [],
    recurringExpenses: [],
    salaries: [],
    otherIncomes: [],
    assetAccounts: [],
    assetSnapshots: [],
    settlements: [],
    settings: { rounding: "round", theme: "system", lastPayerId: members[0].id },
    auditLog: []
  };
}

export function applyCategorySplit(state) {
  if ((state.categoryMigrationVersion || 0) >= CATEGORY_MIGRATION_VERSION) return state;
  const now = new Date().toISOString();
  const oldCategory = state.categories.find((item) => item.name === "水道光熱費");
  const ensureCategory = (id, name) => {
    let item = state.categories.find((category) => category.name === name);
    if (!item) {
      item = {
        id, name, displayOrder: state.categories.length + 1, isActive: true,
        createdAt: now, updatedAt: now
      };
      state.categories.push(item);
    }
    return item;
  };
  const water = ensureCategory("category_water", "水道");
  const energy = ensureCategory("category_energy", "電気・ガス");
  if (oldCategory) oldCategory.isActive = false;

  const selectCategory = (text) => {
    if (/水道/.test(text)) return water.id;
    return energy.id;
  };
  state.expenses.forEach((expense) => {
    if (expense.categoryId !== oldCategory?.id) return;
    expense.categoryId = selectCategory(expense.description || "");
    expense.updatedAt = now;
  });
  state.recurringExpenses.forEach((recurring) => {
    if (recurring.categoryId !== oldCategory?.id) return;
    recurring.categoryId = selectCategory(recurring.name || "");
    recurring.updatedAt = now;
  });
  state.expenses.forEach((expense) => {
    if (expense.categoryId === energy.id || String(expense.description || "").trim() !== "電気・ガス") return;
    expense.categoryId = energy.id;
    expense.updatedAt = now;
  });
  state.recurringExpenses.forEach((recurring) => {
    if (recurring.categoryId === energy.id || String(recurring.name || "").trim() !== "電気・ガス") return;
    recurring.categoryId = energy.id;
    recurring.updatedAt = now;
  });
  state.categoryMigrationVersion = CATEGORY_MIGRATION_VERSION;
  return state;
}

export function applyAssetTypeMigration(state) {
  if ((state.assetTypeMigrationVersion || 0) >= ASSET_TYPE_MIGRATION_VERSION) return state;
  state.assetAccounts.forEach((account) => {
    account.type = account.type === "証券" ? "証券" : "現金";
  });
  state.assetSnapshots.forEach((snapshot) => {
    if (!snapshot.typeBalances) return;
    const securities = Number(snapshot.typeBalances["証券"] || 0);
    const total = Object.values(snapshot.typeBalances)
      .reduce((sum, amount) => sum + Number(amount || 0), 0);
    snapshot.typeBalances = { 現金: total - securities, 証券: securities };
  });
  state.assetTypeMigrationVersion = ASSET_TYPE_MIGRATION_VERSION;
  return state;
}

const REQUIRED_ARRAYS = [
  "months", "expenses", "recurringExpenses", "salaries", "otherIncomes",
  "assetAccounts", "assetSnapshots", "settlements", "members", "categories", "auditLog"
];

export function validateState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("家計簿のデータの形式が正しくありません");
  }
  for (const key of REQUIRED_ARRAYS) {
    if (!Array.isArray(state[key])) throw new Error(`${key}は配列である必要があります`);
    if (state[key].some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
      throw new Error(`${key}の要素はオブジェクトである必要があります`);
    }
  }
  if (typeof state.selectedMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(state.selectedMonth)) {
    throw new Error("selectedMonthが不正です");
  }
  if (!state.settings || typeof state.settings !== "object" || Array.isArray(state.settings)) {
    throw new Error("settingsはオブジェクトである必要があります");
  }
  return state;
}

export function migrateState(state) {
  validateState(state);
  applyAssetTypeMigration(applyCategorySplit(state));
  if ((state.workflowVersion || 1) < WORKFLOW_VERSION) {
    state.months.forEach((month) => {
      if (month.status === "settled") month.status = "confirmed";
    });
    state.workflowVersion = WORKFLOW_VERSION;
  }
  return state;
}

async function apiJson(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const body = await response.json().catch(() => ({}));
    if (controller.signal.aborted) throw new Error("通信タイムアウト");
    if (!response.ok) {
      const error = new Error(body.error || `保存サーバーとの通信に失敗しました（${response.status}）`);
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  } catch (error) {
    if (controller.signal.aborted) throw new Error("通信が15秒以内に完了しませんでした。電波や接続を確認して再試行してください");
    throw error;
  } finally { clearTimeout(timeout); }
}

export async function loadState(retry = false) {
  const body = await apiJson("/api/state", retry ? { cache: "no-store" } : { mode: "cors", credentials: "same-origin" });
  return { state: migrateState(body.state), storage: body.storage };
}

export async function sendNewExpense(expense) {
  const result = await apiJson("/api/expenses", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(expense)
  });
  if (result.id !== expense.id) throw new Error("登録結果を確認できませんでした");
  return result;
}

export async function listChanges(before = null) {
  return apiJson(`/api/history?limit=50${before ? `&before=${before}` : ""}`);
}

// 大きな送信だけ gzip で圧縮する。家計簿全体は約130KBあり、圧縮すると約10分の1になる。
// 圧縮できない古いブラウザでは、そのまま送る
const COMPRESS_MIN_BYTES = 4096;
async function jsonBody(value) {
  const text = JSON.stringify(value);
  if (text.length < COMPRESS_MIN_BYTES || typeof globalThis.CompressionStream !== "function") return { body: text, headers: {} };
  try {
    const stream = new Blob([text]).stream().pipeThrough(new globalThis.CompressionStream("gzip"));
    const body = new Uint8Array(await new Response(stream).arrayBuffer());
    return { body, headers: { "Content-Encoding": "gzip" } };
  } catch {
    return { body: text, headers: {} };
  }
}

export async function saveState(state, operation = null, expectedUpdatedAt = null, baseState = null) {
  validateState(state);
  const send = async (/** @type {any} */ value) => {
    const { body, headers } = await jsonBody(value);
    return apiJson("/api/state", {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...headers, ...(operation ? { "X-Kakeibo-Operation": operation } : {}) },
      body
    });
  };
  if (!expectedUpdatedAt) return send(state);
  // 元の状態（baseState）は、別の端末と競合してサーバーが覚えていないときだけ送る
  try {
    return await send({ state, expectedUpdatedAt });
  } catch (error) {
    if (!(error.status === 409 && error.body?.needBase && baseState)) throw error;
    return send({ state, expectedUpdatedAt, baseState });
  }
}

export async function listBackups() { return apiJson("/api/backups"); }
export async function createManualBackup() { return apiJson("/api/backups", { method: "POST" }); }
export async function restoreBackup(fileName) {
  return apiJson("/api/backups/restore", {
    method: "POST", headers: { "Content-Type": "application/json"}, body: JSON.stringify({ fileName })
  });
}

export function createMonth(state, key, inherit = true) {
  if (state.months.some((month) => month.key === key)) return state;
  const previous = state.months.reduce((latest, month) =>
    month.key < key && (!latest || month.key > latest.key) ? month : latest, null);
  const shares = inherit && previous?.shares
    ? { ...previous.shares }
    : Object.fromEntries(state.members.map((member) => [member.id, member.share]));
  state.months.push({
    id: uid("month"), key, status: "open", shares, shareSnapshot: null,
    confirmationSnapshot: null, memo: "", confirmedAt: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  });
  state.months.sort((a, b) => a.key.localeCompare(b.key));
  return state;
}

export function activeExpenses(state, monthKey) {
  return state.expenses.filter((expense) => expense.targetMonth === monthKey && !expense.deletedAt);
}

export function importState(text) {
  const parsed = JSON.parse(text);
  if (parsed && typeof parsed === "object") delete parsed.exportedAt;
  return migrateState(parsed);
}
