import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diffStates } from "../scripts/change-log.js";
import { createServer } from "../scripts/server.js";
import { openStateDatabase } from "../scripts/state-db.js";

const clone = (value) => structuredClone(value);
const expense = (fields) => ({
  id: "e1", paymentDate: "2026-11-03", targetMonth: "2026-11", payerId: "member_a", amount: 2480,
  categoryId: "category_1", description: "スーパー", memo: "", expenseType: "shared", deletedAt: null, ...fields
});

test("保存前後の差分から、追加・変更・削除・復元と変わった項目を読める形で記録する", () => {
  const base = { members: [{ id: "member_a", shortName: "A" }, { id: "member_b", shortName: "B" }], categories: [{ id: "category_1", name: "食費" }], settings: { rounding: "round" }, expenses: [] };
  const added = { ...clone(base), expenses: [expense({})] };
  assert.deepEqual(diffStates(base, added), [{ area: "支出", action: "add", recordId: "e1", label: "食費 スーパー ¥2,480", changes: [] }]);

  const edited = clone(added);
  Object.assign(edited.expenses[0], { amount: 2680, payerId: "member_b", updatedAt: "x" });
  const [update] = diffStates(added, edited);
  assert.equal(update.action, "update");
  assert.equal(update.changes.length, 2);
  assert.ok(update.changes.some((change) => change.field === "金額" && change.before === "¥2,480" && change.after === "¥2,680"));
  assert.ok(update.changes.some((change) => change.field === "支払った人" && change.after === "B"));
  assert.ok(!update.changes.some((change) => change.field === "updatedAt"), "更新日時は記録しない");

  const deleted = clone(edited);
  deleted.expenses[0].deletedAt = "2026-11-04T00:00:00Z";
  assert.equal(diffStates(edited, deleted)[0].action, "delete");
  assert.equal(diffStates(deleted, edited)[0].action, "restore");

  const foreignTrip = { ...clone(base), expenses: [expense({ id: "e2", amount: 3868, currency: "USD", foreignAmount: 25.4, exchangeRate: 152.3 })] };
  assert.equal(diffStates(base, foreignTrip)[0].label, "食費 スーパー ¥3,868（USD 25.40）");

  const rounding = { ...clone(base), settings: { rounding: "floor", lastPayerId: "member_b" } };
  assert.deepEqual(diffStates(base, rounding), [{ area: "設定", action: "update", recordId: "settings", label: "設定", changes: [{ field: "端数処理", before: "round", after: "floor" }] }]);
});

test("保存すると、誰が（端末の持ち主）変更したかと一緒に履歴へ残り、新しい順に読める", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-history-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const initial = await fetch(`${base}/api/state`).then((response) => response.json());
  const next = clone(initial.state);
  next.expenses.push(expense({ id: "history_expense", targetMonth: next.selectedMonth, categoryId: next.categories[0].id }));
  const saved = await fetch(`${base}/api/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "X-Kakeibo-Actor": "member_b", "X-Kakeibo-Device": "device_phone_1" },
    body: JSON.stringify({ state: next, expectedUpdatedAt: initial.storage.updatedAt, baseState: initial.state })
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();

  const edited = clone(savedBody.state);
  edited.expenses.find((item) => item.id === "history_expense").amount = 3000;
  storage.save(edited, null, savedBody.storage.updatedAt, savedBody.state, { actor: "member_a", device: "device_pc" });

  const history = await fetch(`${base}/api/history`).then((response) => response.json());
  assert.deepEqual(history.entries.slice(0, 2).map((entry) => [entry.actor, entry.device, entry.area, entry.action]),
    [["member_a", "device_pc", "支出", "update"], ["member_b", "device_phone_1", "支出", "add"]]);
  assert.deepEqual(history.entries[0].changes, [{ field: "金額", before: "¥2,480", after: "¥3,000" }]);

  // 不正な端末情報は記録しない
  const again = clone(edited);
  again.expenses.find((item) => item.id === "history_expense").memo = "メモ";
  storage.save(again, null, null, null, { actor: "<script>", device: "x".repeat(200) });
  const [latest] = storage.listChanges({ limit: 1 }).entries;
  assert.deepEqual([latest.actor, latest.device], [null, null]);

  // ページ送り
  const page = storage.listChanges({ limit: 1 });
  assert.equal(page.hasMore, true);
  assert.equal(storage.listChanges({ limit: 1.5 }).entries.length, 1);
  const nextPage = storage.listChanges({ before: page.entries[0].id, limit: 5 });
  assert.ok(nextPage.entries.every((entry) => entry.id < page.entries[0].id));
});

test("大量の変更は1件にまとめ、バックアップからの復元も履歴に残る", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-history-bulk-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const current = storage.read();
  const bulk = clone(current.state);
  for (let index = 0; index < 400; index += 1) bulk.expenses.push(expense({ id: `bulk_${index}`, targetMonth: bulk.selectedMonth }));
  const saved = storage.save(bulk, "expense-created", current.updatedAt, current.state, { actor: "member_a" });
  const [summary] = storage.listChanges({ limit: 1 }).entries;
  assert.deepEqual([summary.area, summary.label, summary.actor], ["まとめて変更", "400件の変更", "member_a"]);
  storage.restore(saved.backup.fileName, { actor: "member_b" });
  const [restored] = storage.listChanges({ limit: 1 }).entries;
  assert.deepEqual([restored.area, restored.action, restored.actor], ["バックアップ", "restore", "member_b"]);
  storage.db.close();
});
