import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as domain from "../js/domain.js";
import * as store from "../js/store.js";

const source = (await readFile(new URL("../js/app.js", import.meta.url), "utf8"))
  .replace(/import \{[\s\S]*?\} from "[^"\n]+";/g, "")
  .replace(/start\(\);\s*$/, "state = loadState(); lastSavedState = cloneState(state); render();");
const state = store.seedState();
state.selectedMonth = "2026-09";
state.months.push({ id: "month", key: state.selectedMonth, shares: { member_a: 6, member_b: 5 } });
state.expenses = [
  ["early", "2026-09-01", 800],
  ["middle", "2026-09-15", 100],
  ["late", "2026-09-27", 500]
].map(([id, paymentDate, amount]) => ({
  id, paymentDate, amount, targetMonth: state.selectedMonth, payerId: "member_a",
  categoryId: "category_1", description: id, expenseType: "shared", includeInSettlement: true, deletedAt: null
}));
const root = { innerHTML: "" };
const listeners = {};
const context = vm.createContext({
  ...domain, ...store, loadState: () => state,
  window: { matchMedia: () => ({ matches: false }), scrollTo: () => {} },
  document: { querySelector: () => root, addEventListener: (name, fn) => { listeners[name] = fn; } }
});
vm.runInContext(source, context);
listeners.click({ target: { closest: () => ({ dataset: { openMonth: state.selectedMonth } }) } });
const order = () => [...root.innerHTML.matchAll(/data-edit="([^"]+)"/g)].map((match) => match[1]);
assert.deepEqual(order(), ["late", "middle", "early"]);
assert.ok(!root.innerHTML.includes('id="expense-sort"'));
assert.ok(root.innerHTML.includes('data-expense-sort="date" aria-label="支払日：降順。押すと昇順"'));
for (const [field, arrow, expected] of [
  ["date", "↑", ["early", "middle", "late"]],
  ["date", "↓", ["late", "middle", "early"]],
  ["amount", "↑", ["middle", "late", "early"]],
  ["amount", "↓", ["early", "late", "middle"]]
]) {
  listeners.click({ target: { closest: () => ({ dataset: { expenseSort: field } }) } });
  assert.deepEqual(order(), expected);
  const buttonMarkup = root.innerHTML.split(`data-expense-sort="${field}"`)[1]?.split("</button>")[0];
  assert.ok(buttonMarkup?.includes(`>${arrow}</span>`));
}
assert.deepEqual(state.expenses.map((item) => item.id), ["early", "middle", "late"]);
console.log("Desktop expense date and amount sorting checked without changing stored order");
