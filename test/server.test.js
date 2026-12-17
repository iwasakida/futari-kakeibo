import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "../scripts/server.js";
import { openStateDatabase } from "../scripts/state-db.js";
import { createMonth } from "../js/store.js";

test("支出を1件ずつ受け付け、開始前の月と受信済みIDの再送を扱う", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-expense-outbox-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    storage.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/api/expenses`;
  const { state } = storage.read();
  const expense = { id: "expense_offline_a", targetMonth: "2099-12", paymentDate: "2099-12-01",
    payerId: "member_a", categoryId: state.categories[0].id, amount: -1234, expenseType: "shared", description: "返金", memo: "" };
  const post = (item) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item) });
  assert.equal((await post(expense)).status, 409);
  createMonth(state, expense.targetMonth);
  storage.save(state);
  const before = storage.createManualBackup().fileName;
  const other = { ...expense, id: "expense_offline_b", payerId: "member_b", amount: 500, expenseType: "personal" };
  const responses = await Promise.all([post(expense), post(other), post(expense)]);
  assert.deepEqual(responses.map(({ status }) => status), [200, 200, 200]);
  assert.deepEqual((await Promise.all(responses.map((response) => response.json()))).map(({ id }) => id), [expense.id, other.id, expense.id]);
  const saved = storage.read();
  const added = saved.state.expenses.filter((item) => item.targetMonth === expense.targetMonth);
  assert.equal(added.length, 2);
  assert.equal(added.find(({ id }) => id === expense.id).amount, -1234);
  assert.equal(added.find(({ id }) => id === other.id).includeInSettlement, false);
  assert.equal(added[0].householdMonthId, saved.state.months.find(({ key }) => key === expense.targetMonth).id);
  assert.equal(saved.autoBackupCount, 2);
  assert.equal(storage.listChanges().entries.filter(({ recordId }) => recordId === expense.id).length, 1);
  storage.restore(before);
  assert.equal(storage.read().state.expenses.some(({ id }) => id === expense.id), false);
  // 復元前のバックアップにまだ入っていなかった未送信の支出は、復元後に再送できる（その後の重複再送は防ぐ）
  assert.equal((await post(expense)).status, 200);
  assert.equal(storage.read().state.expenses.filter(({ id }) => id === expense.id).length, 1);
  assert.deepEqual(await (await post(expense)).json(), { id: expense.id });
  assert.equal(storage.read().state.expenses.filter(({ id }) => id === expense.id).length, 1);
});

test("APIはブラウザやホスト名に依存せず同じstateを保存・取得・バックアップする", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-api-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const { port } = server.address();
  const localhost = `http://localhost:${port}`;
  const loopback = `http://127.0.0.1:${port}`;

  const initial = await fetch(`${localhost}/api/state`).then((response) => response.json());
  assert.equal(initial.storage.state, undefined);
  assert.equal(initial.storage.backupDirectory.endsWith("backups"), true);
  assert.equal(initial.storage.autoBackupCount, 0);
  initial.state.selectedMonth = "2099-12";
  initial.state.months.push({ id: "test_month_2099_12", key: "2099-12", status: "open", shares: { member_a: 6, member_b: 5 } });
  initial.state.expenses.push(
    { id: "sqlite_test_expense_1", targetMonth: "2099-12", payerId: "member_a", amount: 1111, expenseType: "shared" },
    { id: "sqlite_test_expense_2", targetMonth: "2099-12", payerId: "member_b", amount: 2222, expenseType: "shared" }
  );
  initial.state.salaries.push(
    { id: "sqlite_test_salary_a", targetMonth: "2099-12", memberId: "member_a", amount: 300000, bonusAmount: 0 },
    { id: "sqlite_test_salary_b", targetMonth: "2099-12", memberId: "member_b", amount: 250000, bonusAmount: 0 }
  );
  initial.state.assetAccounts.push(
    { id: "sqlite_test_a_cash", memberId: "member_a", type: "現金", balance: 100000 },
    { id: "sqlite_test_a_securities", memberId: "member_a", type: "証券", balance: 200000 },
    { id: "sqlite_test_b_cash", memberId: "member_b", type: "現金", balance: 300000 },
    { id: "sqlite_test_b_securities", memberId: "member_b", type: "証券", balance: 400000 }
  );
  initial.state.assetSnapshots.push({
    id: "sqlite_test_snapshot", recordedDate: "2099-12-31", totalBalance: 1000000,
    typeBalances: { "現金": 400000, "証券": 600000 }
  });
  const saved = await fetch(`${loopback}/api/state`, {
    method: "PUT", headers: { "Content-Type": "application/json", "X-Kakeibo-Operation": "expense-created" }, body: JSON.stringify(initial.state)
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.equal(savedBody.storage.lastAutoBackupOperation, "expense-created");
  assert.equal(savedBody.storage.autoBackupCount, 1);
  const reloaded = await fetch(`${localhost}/api/state`).then((response) => response.json());
  assert.equal(reloaded.state.selectedMonth, "2099-12");
  assert.equal(reloaded.state.expenses.length, 2);
  assert.equal(reloaded.state.salaries.length, 2);
  assert.equal(reloaded.state.assetAccounts.length, 4);
  assert.equal(reloaded.state.assetSnapshots.length, 1);
  assert.equal(reloaded.state.expenses.filter((item) => item.id.startsWith("sqlite_test_")).reduce((sum, item) => sum + item.amount, 0), 3333);
  assert.equal(reloaded.state.salaries.reduce((sum, item) => sum + item.amount + (item.bonusAmount || 0), 0), 550000);
  assert.equal(reloaded.state.assetAccounts.reduce((sum, item) => sum + item.balance, 0), 1000000);
  const direct = storage.read().state;
  assert.deepEqual(direct, reloaded.state);

  const backupResponse = await fetch(`${loopback}/api/backup`);
  const backup = await backupResponse.json();
  assert.deepEqual({ ...backup, exportedAt: undefined }, { ...reloaded.state, exportedAt: undefined });
  assert.match(backupResponse.headers.get("content-disposition"), /futari-kakeibo-/);

  const invalidJson = await fetch(`${localhost}/api/state`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: "{"
  });
  assert.equal(invalidJson.status, 400);
  const invalidState = await fetch(`${localhost}/api/state`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}"
  });
  assert.equal(invalidState.status, 400);
  const brokenRecord = await fetch(`${localhost}/api/state`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...reloaded.state, expenses: [null] })
  });
  assert.equal(brokenRecord.status, 400);
  const wrongType = await fetch(`${localhost}/api/state`, { method: "PUT", body: "{}" });
  assert.equal(wrongType.status, 415);
  const tooLarge = await fetch(`${localhost}/api/state`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: `{"x":"${"a".repeat(2 * 1024 * 1024)}"}`
  });
  assert.equal(tooLarge.status, 413);
  const preserved = await fetch(`${localhost}/api/state`).then((response) => response.json());
  assert.deepEqual(preserved.state, reloaded.state);
});

test("手動バックアップ一覧と安全な復元を提供する", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-backups-api-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const initial = await fetch(`${base}/api/state`).then((response) => response.json());
  const manual = await fetch(`${base}/api/backups`, { method: "POST" }).then((response) => response.json());
  assert.equal(manual.ok, true);
  assert.match(manual.fileName, /-manual\.json$/);
  const listed = await fetch(`${base}/api/backups`).then((response) => response.json());
  assert.equal(listed.backups.length, 1);
  assert.equal(listed.backups[0].kind, "manual");

  const changed = structuredClone(initial.state);
  changed.selectedMonth = "2099-12";
  await fetch(`${base}/api/state`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(changed) });
  const traversal = await fetch(`${base}/api/backups/restore`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileName: "../state.sqlite" })
  });
  assert.equal(traversal.status, 400);
  const restored = await fetch(`${base}/api/backups/restore`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileName: manual.fileName })
  }).then((response) => response.json());
  assert.equal(restored.ok, true);
  assert.equal(storage.read().state.selectedMonth, initial.state.selectedMonth);
  const after = await fetch(`${base}/api/backups`).then((response) => response.json());
  assert.ok(after.backups.some((item) => item.kind === "pre-restore"));

  const putRestore = (expectedUpdatedAt) => fetch(`${base}/api/state`, {
    method: "PUT", headers: { "Content-Type": "application/json", "X-Kakeibo-Operation": "json-restored" },
    body: JSON.stringify({ state: changed, expectedUpdatedAt, baseState: initial.state })
  });
  assert.equal((await putRestore(initial.storage.updatedAt)).status, 409);
  assert.equal(storage.read().state.selectedMonth, initial.state.selectedMonth);
  assert.equal((await putRestore(storage.read().updatedAt)).status, 200);
  assert.equal(storage.read().state.selectedMonth, changed.selectedMonth);
  const preRestore = storage.listBackups().filter((item) => item.kind === "pre-restore");
  assert.equal(preRestore.length, 2);
  const oldStates = await Promise.all(preRestore.map(async (item) =>
    JSON.parse(await readFile(join(directory, "backups", item.fileName), "utf8")).selectedMonth));
  assert.ok(oldStates.includes(initial.state.selectedMonth));
  assert.equal(storage.listChanges().entries[0].label, "JSONファイルから復元");
});

test("保存は gzip 圧縮でも受け取り、競合時はサーバーが覚えている元の版でマージする", async (context) => {
  const { gzipSync } = await import("node:zlib");
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-light-save-"));
  const file = join(directory, "state.sqlite");
  let storage = openStateDatabase(file, join(directory, "backups"));
  let server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const put = (body, gzip = true) => fetch(`${base()}/api/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...(gzip ? { "Content-Encoding": "gzip" } : {}) },
    body: gzip ? gzipSync(JSON.stringify(body)) : JSON.stringify(body)
  });

  // 端末AとBが同じ版を読む
  const initial = await fetch(`${base()}/api/state`).then((response) => response.json());
  const fromA = structuredClone(initial.state);
  fromA.expenses.push({ id: "light_a", targetMonth: "2026-06", payerId: "member_a", amount: 100, expenseType: "shared" });
  const savedA = await put({ state: fromA, expectedUpdatedAt: initial.storage.updatedAt });
  assert.equal(savedA.status, 200);

  // Bは古い版のまま、元の状態を付けずに保存しても、Aの支出を消さずにマージされる
  const fromB = structuredClone(initial.state);
  fromB.expenses.push({ id: "light_b", targetMonth: "2026-06", payerId: "member_b", amount: 200, expenseType: "shared" });
  const savedB = await put({ state: fromB, expectedUpdatedAt: initial.storage.updatedAt });
  assert.equal(savedB.status, 200);
  const ids = storage.read().state.expenses.map((item) => item.id);
  assert.ok(ids.includes("light_a") && ids.includes("light_b"));

  // 再起動して元の版を忘れたら、元の状態を付けて送り直すよう求める
  server.close(); storage.db.close();
  storage = openStateDatabase(file, join(directory, "backups"));
  server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  const fromC = structuredClone(initial.state);
  fromC.expenses.push({ id: "light_c", targetMonth: "2026-06", payerId: "member_a", amount: 300, expenseType: "shared" });
  const retry = await put({ state: fromC, expectedUpdatedAt: initial.storage.updatedAt });
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).needBase, true);
  const withBase = await put({ state: fromC, expectedUpdatedAt: initial.storage.updatedAt, baseState: initial.state }, false);
  assert.equal(withBase.status, 200);
  assert.ok(storage.read().state.expenses.some((item) => item.id === "light_c"));

  // 壊れた圧縮データは400
  const broken = await fetch(`${base()}/api/state`, {
    method: "PUT", headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" }, body: "not gzip"
  });
  assert.equal(broken.status, 400);
});
