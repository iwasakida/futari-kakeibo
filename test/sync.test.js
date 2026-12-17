import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mergeStates, openStateDatabase } from "../scripts/state-db.js";
import { seedState } from "../js/store.js";

test("同じ月・給与・固定費を別端末が同時に作成した場合は二重登録しない", () => {
  const base = seedState();
  for (const [collection, record] of [
    ["months", { key: "2026-10" }],
    ["salaries", { targetMonth: "2026-10", memberId: "member_a" }],
    ["expenses", { targetMonth: "2026-10", recurringExpenseId: "recurring_a" }]
  ]) {
    const local = structuredClone(base);
    const remote = structuredClone(base);
    local[collection].push({ ...record, id: "local" });
    remote[collection].push({ ...record, id: "remote" });
    assert.throws(() => mergeStates(base, local, remote), (error) => error.code === "STATE_CONFLICT", collection);
  }
});

test("古い端末の別レコード変更を統合し、同一レコード競合は拒否する", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-sync-"));
  const backupDirectory = join(directory, "backups");
  const storage = openStateDatabase(join(directory, "state.sqlite"), backupDirectory);
  const initial = storage.read();
  const base = structuredClone(initial.state);
  const pc = structuredClone(base);
  pc.expenses.push({ id: "pc-expense", targetMonth: pc.selectedMonth, amount: 1111 });
  const phone = structuredClone(base);
  phone.expenses.push({ id: "phone-expense", targetMonth: phone.selectedMonth, amount: 2222 });
  phone.salaries.push({ id: "phone-salary", targetMonth: phone.selectedMonth, memberId: "member_a", amount: 300000, bonusAmount: 0 });
  phone.assetAccounts.push({ id: "phone-asset", memberId: "member_a", type: "現金", balance: 500000 });
  phone.assetSnapshots.push({ id: "phone-snapshot", accountId: "phone-asset", balance: 500000, totalBalance: 500000 });

  storage.save(pc, "expense-created", initial.updatedAt, base);
  const merged = storage.save(phone, "asset-created", initial.updatedAt, base);
  assert.equal(merged.merged, true);
  assert.ok(merged.state.expenses.some((item) => item.id === "pc-expense"));
  assert.ok(merged.state.expenses.some((item) => item.id === "phone-expense"));
  assert.ok(merged.state.salaries.some((item) => item.id === "phone-salary"));
  assert.ok(merged.state.assetAccounts.some((item) => item.id === "phone-asset"));

  const backup = storage.listBackups().find((item) => item.operation === "asset-created");
  assert.ok(backup);
  const backupState = JSON.parse(await readFile(join(backupDirectory, backup.fileName), "utf8"));
  assert.ok(backupState.expenses.some((item) => item.id === "phone-expense"));
  assert.ok(backupState.salaries.some((item) => item.id === "phone-salary"));
  assert.ok(backupState.assetAccounts.some((item) => item.id === "phone-asset"));

  const latest = storage.read();
  const firstEdit = structuredClone(latest.state);
  const secondEdit = structuredClone(latest.state);
  firstEdit.expenses.find((item) => item.id === "pc-expense").amount = 3333;
  secondEdit.expenses.find((item) => item.id === "pc-expense").amount = 4444;
  storage.save(firstEdit, null, latest.updatedAt, latest.state);
  assert.throws(() => storage.save(secondEdit, null, latest.updatedAt, latest.state), (error) => error.code === "STATE_CONFLICT");
  storage.db.close();
});
