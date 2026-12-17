import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as domain from "../js/domain.js";
import * as store from "../js/store.js";
import { mergeStates } from "../scripts/state-db.js";

const source = (await readFile(new URL("../js/app.js", import.meta.url), "utf8"))
  .replace(/import \{[\s\S]*?\} from "[^"\n]+";/g, "")
  .replace(/start\(\);\s*$/, 'state = initialState; storageInfo = { updatedAt: "v0" }; lastSavedState = cloneState(state); view = "expenses"; render();');
const clone = (value) => JSON.parse(JSON.stringify(value));

test("金額欄は円表記を除去し、入力途中の式を残して確定時に計算する", () => {
  const app = setup();
  const field = { value: "￥1099円", matches: (selector) => selector === "[data-money-input]" };
  app.context.testMoneyField = field;
  app.run("normalizeMoneyField(testMoneyField)");
  assert.equal(field.value, "1099");
  field.value = "1000+100+100-50";
  app.run("normalizeMoneyField(testMoneyField)");
  assert.equal(field.value, "1000+100+100-50");
  app.listeners.focusout({ target: field });
  assert.equal(field.value, "1150");
  field.matches = () => true;
  field.value = "1000+999";
  app.run("normalizeMoneyField(testMoneyField)");
  assert.equal(field.value, "1000+999", "grouping must not concatenate operands");
  app.listeners.focusout({ target: field });
  assert.equal(field.value, "1,999");
  field.value = "1000+";
  app.listeners.focusout({ target: field });
  assert.equal(field.value, "1000+", "incomplete expressions stay visible for correction");
});

test("カテゴリーは全期間の使用回数順で、削除済みを除外し同数の順序と元データを保持する", () => {
  const app = setup();
  app.run(`state.expenses = [
    { categoryId: "category_5" }, { categoryId: "category_5", targetMonth: "2026-09" },
    { categoryId: "category_6" }, { categoryId: "category_6", deletedAt: "2026-10-05" },
    { categoryId: "category_1" }
  ];`);
  const original = app.run('JSON.stringify(state.categories)');
  assert.deepEqual(Array.from(app.run('categoriesByUsage().slice(0, 4).map(item => item.id)')),
    ["category_5", "category_1", "category_6", "category_2"]);
  assert.equal(app.run('JSON.stringify(state.categories)'), original);
  app.run('state.expenses.push({ categoryId: "category_6" }, { categoryId: "category_6" })');
  assert.equal(app.run('categoriesByUsage()[0].id'), "category_6");
});

test("資産の前月比は最新記録の1か月前を使い、表示期間に左右されない", () => {
  const app = setup();
  app.run(`assetTrendRecords = () => [
    ["2026-11-06", 100, 200], ["2026-11-30", 120, 230],
    ["2026-12-01", 130, 240], ["2026-12-06", 150, 260]
  ].map(([date, a, b]) => ({ date, total: a + b, segments: [
    { memberId: "member_a", amount: a }, { memberId: "member_b", amount: b }
  ] }));`);
  const label = "前月比（2026/11/06比）";
  for (const period of [6, 0]) {
    const html = app.run(`trendPeriod = ${period}; home()`);
    assert.ok(html.includes(`<small>${label} ${app.run('signedYenLabel(110)')}</small>`));
    for (const difference of [110, 50, 60]) {
      assert.ok(html.includes(`<em>${label} </em>${app.run(`signedYenLabel(${difference})`)}`));
    }
  }
});

test("資産の比較は前月同日の前後から最も近い記録を使い、同じ距離なら古い方を使う", () => {
  const app = setup();
  const setRecordDates = (dates) => app.run(`assetTrendRecords = () => ${JSON.stringify(dates)}.map((date, index) =>
    ({ date, total: (index + 1) * 100, segments: [] }));`);
  for (const [dates, expectedDate, difference] of [
    [["2026-11-02", "2026-11-07", "2026-12-06"], "2026/11/07", 100],
    [["2026-11-04", "2026-11-08", "2026-12-06"], "2026/11/04", 200],
    [["2025-11-30", "2026-01-02", "2026-01-18"], "2026/01/02", 100],
    [["2024-02-28", "2024-02-29", "2024-03-01", "2024-03-31"], "2024/02/29", 200],
    [["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-31"], "2026/02/28", 200]
  ]) {
    setRecordDates(dates);
    assert.ok(app.run("home()").includes(`<em>前月比（${expectedDate}比） </em>${app.run(`signedYenLabel(${difference})`)}`), dates.join(", "));
  }
  setRecordDates(["2026-12-06"]);
  assert.ok(app.run("home()").includes("比較データなし"));
});

test("資産推移は全期間を表示し、記録日の間隔を横軸に反映する", () => {
  const app = setup();
  app.run(`assetTrendRecords = () => [
    "2025-11-30", "2025-12-01", "2026-11-01", "2026-11-02"
  ].map((date) => ({ date, total: 300, segments: [
    { memberId: "member_a", amount: 100 },
    { memberId: "member_b", amount: 200 }
  ] }));`);
  const graph = (period) => app.run(`trendPeriod = ${period}; home()`).split('<div class="asset-line-plot">')[1].split("</div>")[0];
  const markup = graph(6);
  assert.equal(graph(0), markup);
  assert.equal(graph(24), markup);
  const dates = [...markup.matchAll(/data-chart-tooltip="(\d{4}\/\d{2}\/\d{2})/g)].map((match) => match[1]);
  assert.deepEqual(dates, ["2025/11/30", "2025/12/01", "2026/11/01", "2026/11/02"]);
  const positions = [...markup.matchAll(/class="asset-line-point[^"]*"[^>]*data-x="([\d.]+)"/g)].map((match) => Number(match[1]));
  assert.ok(positions[0] > 4);
  assert.ok(Math.abs((positions[2] - positions[1]) / (positions[3] - positions[2]) - 335) < 0.001);
  const months = [...markup.matchAll(/class="asset-line-date"[^>]*>(\d{4}\/\d{2})</g)].map((match) => match[1]);
  assert.deepEqual(months, ["2025/11", "2026/02", "2026/05", "2026/08", "2026/11"]);
});

test("資産推移は、まだ登録していない頃の0円の記録から線を始めない", () => {
  const app = setup();
  app.run(`assetTrendRecords = () => [
    { date: "2026-09-12", total: 0, segments: [{ memberId: "member_a", amount: 0 }, { memberId: "member_b", amount: 0 }] },
    { date: "2026-09-13", total: 3600000, segments: [{ memberId: "member_a", amount: 3600000 }, { memberId: "member_b", amount: 0 }] },
    { date: "2026-09-14", total: 8400000, segments: [{ memberId: "member_a", amount: 3600000 }, { memberId: "member_b", amount: 4800000 }] },
    { date: "2026-11-25", total: 9700000, segments: [{ memberId: "member_a", amount: 5000000 }, { memberId: "member_b", amount: 4700000 }] }
  ];`);
  const html = app.run("home()");
  const plot = html.split('<div class="asset-line-chart">')[1].split('<div class="asset-line-legend"')[0];
  const dates = [...plot.matchAll(/data-chart-tooltip="(\d{4}\/\d{2}\/\d{2})/g)].map((match) => match[1]);
  assert.deepEqual(dates, ["2026/09/14", "2026/11/25"]);
  assert.ok(!plot.includes(">0万円<"), "縦軸は0円から始めない");
  assert.equal((plot.match(/is-latest/g) || []).length, 1);
});

function setup(localStorage, clock) {
  const initialState = store.seedState();
  initialState.selectedMonth = "2026-10";
  store.createMonth(initialState, initialState.selectedMonth);
  let remote = clone(initialState);
  let version = "v0";
  let fail = false;
  let loseResponse = false;
  let writes = [];
  const listeners = {};
  const windowListeners = {};
  const style = {};
  const root = { innerHTML: "", classList: { add() {}, remove() {} } };
  const dialog = { open: false, showModal() { this.open = true; }, close() { this.open = false; } };
  const elements = new Map();
  const field = (name) => {
    if (!elements.has(name)) elements.set(name, { textContent: "", focused: false, invalid: false,
      focus() { this.focused = true; }, scrollIntoView() {}, closest: () => null,
      setAttribute() { this.invalid = true; }, removeAttribute() { this.invalid = false; } });
    return elements.get(name);
  };
  const form = { values: { amount: "2480", paymentDate: "2026-10-05", targetMonth: "2026-10", payerId: "member_a",
    categoryId: "category_5", expenseType: "shared", description: "食材", memo: "" }, dataset: { targetMonth: "2026-10" },
    querySelector: (selector) => field(selector === "#form-error" ? "error" : selector.match(/name="([^"]+)"/)?.[1]),
    querySelectorAll: () => [] };
  const viewport = { height: 380, offsetTop: 10, scale: 1, addEventListener() {} };
  let reloads = 0;
  const context = vm.createContext({
    ...domain, ...store, ...clock, initialState,
    loadState: async () => ({ state: clone(remote), storage: { updatedAt: version } }),
    saveState: async (local, _operation, expected, base) => {
      writes.push(clone(local));
      if (fail) throw new Error("通信失敗");
      remote = expected === version ? clone(local) : mergeStates(clone(base), clone(local), remote);
      version = `v${writes.length}`;
      if (loseResponse) { loseResponse = false; throw new Error("応答を受信できませんでした"); }
      return { state: clone(remote), storage: { updatedAt: version } };
    },
    FormData: class { constructor(input) { this.values = input.values; } get(name) { return this.values[name] || null; } getAll(name) { return this.values[name] || []; } },
    window: { localStorage, visualViewport: viewport, matchMedia: () => ({ matches: true }), scrollTo() {}, location: { reload() { reloads++; } }, addEventListener: (name, fn) => { windowListeners[name] = fn; } },
    document: { querySelector: (selector) => selector === "[data-expense-discard-dialog]" ? dialog : selector.includes("input") ? field("amount") : selector.startsWith("#expense-form") ? form : root,
      documentElement: { style: { setProperty: (key, value) => { style[key] = value; } } },
      addEventListener: (name, fn) => { listeners[name] = fn; } },
    setTimeout() {}, clearTimeout() {}, confirm: () => true
  });
  vm.runInContext(source, context);
  const run = (code) => vm.runInContext(code, context);
  context.testForm = form;
  return { form, root, dialog, field, viewport, style, windowListeners, listeners, run, writes,
    context,
    remote: () => remote, reloads: () => reloads, setFail: (value) => { fail = value; }, loseResponse: () => { loseResponse = true; },
    addRemote: (item) => { remote.expenses.push(item); version = "other-device"; } };
}

test("スマホ入力：検証・通信失敗・再試行・連続入力・日付修正・返金", async () => {
  const app = setup();
  app.run('openExpenseSheet("2026-10-05")');
  assert.ok(!app.root.innerHTML.includes("今日の支出を入力"));
  assert.equal(app.style["--expense-viewport-height"], "380px");
  app.viewport.scale = 2;
  app.viewport.height = 200;
  app.run("updateExpenseViewport()");
  assert.equal(app.style["--expense-viewport-height"], "380px", "pinch zoom must not resize the sheet");
  app.form.values.amount = "0";
  await app.run("saveExpense(testForm)");
  assert.equal(app.field("amount").focused, true);
  assert.equal(app.writes.length, 0);
  app.form.values.amount = "２，４８０";
  app.form.values.categoryId = "";
  await app.run("saveExpense(testForm)");
  assert.equal(app.field("categoryId").focused, true);
  assert.equal(app.writes.length, 0);
  app.form.values.categoryId = "category_5";
  app.setFail(true);
  assert.equal(await app.run("saveExpense(testForm)"), false);
  assert.equal(app.form.values.amount, "２，４８０");
  assert.match(app.field("error").textContent, /入力内容は残っています/);
  assert.equal(app.run("state.expenses.length"), 0);
  const firstId = app.writes[0].expenses[0].id;
  app.setFail(false);
  app.form.values.continue = "on";
  assert.equal(await app.run("saveExpense(testForm)"), true);
  assert.equal(app.remote().expenses.length, 1);
  assert.equal(app.remote().expenses[0].id, firstId);
  assert.equal(app.remote().expenses[0].amount, 2480);
  assert.equal(app.run("mobileExpenseSheetOpen"), true);
  assert.ok(app.root.innerHTML.includes('name="continue" checked'));
  app.form.values.continue = "";
  app.form.values.amount = "-500";
  app.form.values.paymentDate = "2026-10-04";
  assert.equal(await app.run("saveExpense(testForm)"), true);
  assert.equal(app.remote().expenses.length, 2);
  assert.equal(app.remote().expenses[1].amount, -500);
  assert.equal(app.remote().expenses[1].paymentDate, "2026-10-04");
  assert.equal(app.run("mobileExpenseSheetOpen"), false);
  assert.equal(app.run("selectedExpenseDate"), "2026-10-04");
  app.run('openExpenseSheet("2026-10-04", state.expenses[1].id)');
  assert.ok(app.root.innerHTML.includes('data-money-rounded value="-500"'));
  assert.ok(!app.root.innerHTML.includes('name="refund"'));
  app.run("expenseSheetDirty = true");
  let warned = false;
  app.windowListeners.beforeunload({ preventDefault() { warned = true; } });
  assert.equal(warned, true);
});

test("日付を選ぶと内容とメモを直接入力でき、キーボード表示時もメモが保存ボタンに隠れない", () => {
  const app = setup();
  app.run('openExpenseSheet("2026-10-05")');
  assert.match(app.root.innerHTML, /<label>内容（任意）<input name="description"/);
  assert.match(app.root.innerHTML, /<label>メモ（任意）<textarea name="memo"/);
  assert.match(app.root.innerHTML, /<details class="expense-sheet-details"><summary>補足を入力<\/summary>/);
  assert.doesNotMatch(app.root.innerHTML, /name="refund"/);
  const order = ['name="payerId"', 'name="expenseType"', 'name="amount"', 'name="categoryId"', 'name="description"', 'name="memo"'];
  const positions = order.map((name) => app.root.innerHTML.indexOf(name));
  assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || positions[index - 1] < position)));

  const memo = { matches: (selector) => selector.includes("textarea"), getBoundingClientRect: () => ({ bottom: 390 }) };
  const sheet = { scrollTop: 0, contains: (target) => target === memo,
    getBoundingClientRect: () => ({ bottom: 400 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ height: 60 }) }) };
  const querySelector = app.context.document.querySelector;
  app.context.document.querySelector = (selector) => selector === ".expense-sheet" ? sheet : querySelector(selector);
  app.context.document.activeElement = memo;
  app.viewport.height = 300;
  app.run("updateExpenseViewport()");
  assert.equal(app.style["--expense-viewport-height"], "300px");
  assert.equal(sheet.scrollTop, 62);
  const amount = { matches: (selector) => selector.includes("input"), getBoundingClientRect: () => ({ bottom: 370 }) };
  sheet.contains = (target) => target === amount;
  sheet.scrollTop = 0;
  app.context.document.activeElement = amount;
  app.run("updateExpenseViewport()");
  assert.equal(sheet.scrollTop, 42, "金額欄も保存ボタンの上に表示する");
});

test("入力中のキャンセルはアプリ内で確認し、続行なら内容を保持する", async () => {
  const app = setup();
  app.run('openExpenseSheet("2026-10-05")');
  app.form.values.description = "入力途中";
  app.run("expenseSheetDirty = true");
  const markup = app.root.innerHTML;
  assert.match(markup, /<dialog class="card expense-discard-dialog"/);
  assert.doesNotMatch(markup, /<form[^>]*>[\s\S]*<dialog class="card expense-discard-dialog"[\s\S]*<\/form>/);
  assert.equal(app.run("closeExpenseSheet()"), false);
  assert.equal(app.dialog.open, true);
  await app.listeners.click({ target: { closest: () => ({ dataset: { keepExpenseSheet: "" } }) } });
  assert.equal(app.dialog.open, false);
  assert.equal(app.run("mobileExpenseSheetOpen"), true);
  assert.equal(app.form.values.description, "入力途中");
  assert.equal(app.root.innerHTML, markup);
  assert.equal(app.run("closeExpenseSheet()"), false);
  await app.listeners.click({ target: { closest: () => ({ dataset: { discardExpenseSheet: "" } }) } });
  assert.equal(app.run("mobileExpenseSheetOpen"), false);
  assert.equal(app.writes.length, 0);
});

test("スマホの計算ボタンと割り算の円単位処理", async () => {
  const app = setup();
  app.run('openExpenseSheet("2026-10-05")');
  assert.match(app.root.innerHTML, /data-money-operator="×"/);
  assert.match(app.root.innerHTML, /data-money-operator="÷"/);
  assert.match(app.root.innerHTML, /data-money-action="calculate">計算<\/button>/);
  assert.match(app.root.innerHTML, /data-money-action="done">完了<\/button>/);
  assert.match(app.root.innerHTML, /enterkeyhint="done"/);
  assert.ok(app.root.innerHTML.indexOf("money-keyboard-tools") > app.root.innerHTML.indexOf("</form>"));
  const amount = { id: "sheet-amount", name: "amount", form: app.form, value: "1000+20", selectionStart: 7, selectionEnd: 7,
    matches: (selector) => selector === "[data-money-input]" || selector === "[data-money-rounded]",
    closest: () => null, removeAttribute() {}, focus() { this.focused = true; }, blur() { this.blurred = true; },
    setRangeText(value, start, end) { this.value = this.value.slice(0, start) + value + this.value.slice(end); } };
  const querySelector = app.context.document.querySelector;
  app.context.document.querySelector = (selector) => selector === "#sheet-amount" ? amount : querySelector(selector);
  app.listeners.focusout({ target: amount });
  await app.listeners.change({ target: amount });
  assert.equal(amount.value, "1000+20", "leaving the amount field must preserve the expression");
  await app.listeners.click({ target: { closest: () => ({ dataset: { moneyOperator: "×" } }) } });
  assert.equal(amount.value, "1000+20×");
  amount.value += "3";
  await app.listeners.click({ target: { closest: () => ({ dataset: { moneyAction: "calculate" } }) } });
  assert.equal(amount.value, "1060");
  assert.equal(amount.focused, true);
  amount.value = "1000+";
  await app.listeners.click({ target: { closest: () => ({ dataset: { moneyAction: "done" } }) } });
  assert.equal(amount.value, "1000+");
  assert.match(app.field("error").textContent, /計算式/);
  assert.equal(amount.blurred, undefined);
  amount.value = "1000×2÷3";
  await app.listeners.click({ target: { closest: () => ({ dataset: { moneyAction: "done" } }) } });
  assert.equal(amount.value, "667");
  assert.equal(amount.blurred, true);
  app.form.values.amount = amount.value;
  app.form.values.categoryId = "category_5";
  assert.equal(await app.run("saveExpense(testForm)"), true);
  assert.equal(app.remote().expenses[0].amount, 667);
});

test("読み込み失敗後は入力データを初期化せず画面内から再試行できる", async () => {
  const app = setup();
  const before = clone(app.remote());
  app.context.loadState = async () => { throw new Error("接続失敗"); };
  await app.run("start()");
  assert.ok(app.root.innerHTML.includes("ページを再読み込み"));
  assert.ok(app.root.innerHTML.includes("iPhoneの通信"));
  assert.ok(app.root.innerHTML.includes("この画面ではデータを初期化していません"));
  await app.listeners.click({ target: { closest: () => ({ dataset: { retryLoad: "" } }) } });
  assert.equal(app.reloads(), 1);
  app.context.loadState = async () => ({ state: clone(before), storage: { updatedAt: "v0" } });
  await app.run("start()");
  assert.ok(app.root.innerHTML.includes("支出管理"));
  assert.deepEqual(app.remote(), before);
});

test("保存の応答を失って再試行しても二重登録せず、入力中の別端末の支出も保持する", async () => {
  const app = setup();
  app.run('openExpenseSheet("2026-10-05")');
  app.loseResponse();
  assert.equal(await app.run("saveExpense(testForm)"), false);
  assert.equal(app.remote().expenses.length, 1);
  app.addRemote({ ...app.remote().expenses[0], id: "other-device-expense", amount: 680, description: "電車" });
  await app.run("refreshSharedState(true)");
  assert.equal(app.run("storageInfo.updatedAt"), "v0", "base version stays paired with the original state until applied");
  assert.equal(await app.run("saveExpense(testForm)"), true);
  assert.equal(app.remote().expenses.length, 2);
  assert.equal(app.remote().expenses.find((item) => item.id === "other-device-expense").amount, 680);
  assert.equal(app.remote().expenses.filter((item) => item.description === "食材").length, 1);
});

test("支出削除：確認を取り消すと保持し、承認した場合だけ削除状態を保存する", async () => {
  const app = setup();
  app.run('openExpenseSheet("2026-10-05")');
  await app.run("saveExpense(testForm)");
  const id = app.remote().expenses[0].id;
  const event = { target: { closest: () => ({ dataset: { delete: id } }) } };
  const writesBefore = app.writes.length;
  app.context.confirm = () => false;
  await app.listeners.click(event);
  assert.equal(app.writes.length, writesBefore);
  assert.equal(app.remote().expenses[0].deletedAt, null);
  app.context.confirm = () => true;
  await app.listeners.click(event);
  assert.ok(app.remote().expenses[0].deletedAt);
  assert.equal(app.remote().expenses[0].amount, 2480);
});

test("資産・収入・固定費・月選択を開いている間は復帰や同期で入力画面を置き換えない", async () => {
  for (const flag of ["assetModalOpen", "otherIncomeModalOpen", "recurringModalOpen", "monthPickerOpen"]) {
    const app = setup();
    app.run(`${flag} = true; formDirty = false; render()`);
    const markup = app.root.innerHTML;
    app.addRemote({ id: "remote", targetMonth: "2026-10", paymentDate: "2026-10-05", amount: 100 });
    await app.run("refreshSharedState(true)");
    assert.equal(app.root.innerHTML, markup);
    assert.equal(app.run("pendingRemoteState.state.expenses.length"), 1);
    app.run(`${flag} = false; flushPendingRemoteState()`);
    assert.equal(app.run("state.expenses.length"), 1);
  }
});

test("資産・収入・固定費のキャンセルで未保存入力を確認し、取り消すと保持する", async () => {
  for (const [flag, action] of [["assetModalOpen", "closeAsset"], ["otherIncomeModalOpen", "closeOtherIncome"], ["recurringModalOpen", "closeRecurring"]]) {
    const app = setup();
    app.run(`${flag} = true; formDirty = true`);
    const event = { target: { closest: () => ({ dataset: { [action]: "" } }) } };
    app.context.confirm = () => false;
    await app.listeners.click(event);
    assert.equal(app.run(flag), true);
    assert.equal(app.run("formDirty"), true);
    app.context.confirm = () => true;
    await app.listeners.click(event);
    assert.equal(app.run(flag), false);
    assert.equal(app.run("formDirty"), false);
  }
});

test("支出以外の入力画面もキーボード表示と回転後の高さに追従し、ズームは維持する", () => {
  const app = setup();
  app.run("assetModalOpen = true; render()");
  app.viewport.height = 240;
  app.viewport.offsetTop = 70;
  app.run("updateExpenseViewport()");
  assert.equal(app.style["--expense-viewport-height"], "240px");
  assert.equal(app.style["--expense-viewport-top"], "70px");
  app.viewport.scale = 2;
  app.viewport.height = 120;
  app.run("updateExpenseViewport()");
  assert.equal(app.style["--expense-viewport-height"], "240px");
});

test("資産・収入・固定費の保存失敗では入力を保持し、再試行成功後に閉じる", async () => {
  for (const loseResponse of [false, true]) {
    for (const [id, flag, values, collection] of [
      ["asset-form", "assetModalOpen", { name: "テスト口座", memberId: "member_a", type: "現金", balance: "123", asOfDate: "2026-10-05" }, "assetAccounts"],
      ["other-income-form", "otherIncomeModalOpen", { name: "テスト収入", memberId: "member_a", amount: "123" }, "otherIncomes"],
      ["recurring-form", "recurringModalOpen", { name: "テスト固定費", payerId: "member_a", amount: "123", dayOfMonth: "5", categoryId: "category_5", expenseType: "shared" }, "recurringExpenses"]
    ]) {
      const app = setup();
      const error = { textContent: "" };
      const form = { id, values, dataset: {}, querySelector: () => error };
      const event = { preventDefault() {}, target: form };
      app.run(`${flag} = true; formDirty = true`);
      const count = app.remote()[collection].length;
      if (loseResponse) app.loseResponse();
      else app.setFail(true);
      await app.listeners.submit(event);
      assert.equal(app.run(flag), true);
      assert.match(error.textContent, /入力内容は残っています/);
      assert.equal(app.remote()[collection].length, count + (loseResponse ? 1 : 0));
      assert.equal(form.values.name, values.name);
      app.setFail(false);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await app.listeners.submit(event);
      assert.equal(app.run(flag), false);
      assert.equal(app.remote()[collection].length, count + 1);
      if (id === "asset-form") assert.equal(app.remote().assetSnapshots.length, 1);
    }
  }
});

test("グラフはタップで詳細を表示し、外側へのタップで閉じる", () => {
  const app = setup();
  let visible = false;
  const tooltip = { textContent: "", style: {}, getBoundingClientRect: () => ({ height: 80 }),
    classList: { add() { visible = true; }, remove() { visible = false; } } };
  const original = app.context.document.querySelector;
  app.context.document.querySelector = (selector) => selector === "#chart-tooltip" ? tooltip : original(selector);
  app.context.window.innerWidth = 375;
  const chart = { dataset: { chartTooltip: "テスト合計 123円" }, getBoundingClientRect: () => ({ left: 340, top: 200 }) };
  app.listeners.pointerup({ pointerType: "touch", target: { closest: () => chart } });
  assert.equal(tooltip.textContent, "テスト合計 123円");
  assert.equal(tooltip.style.left, "175px");
  assert.equal(tooltip.style.top, "110px");
  assert.equal(visible, true);
  app.listeners.pointerout({ pointerType: "touch" });
  assert.equal(visible, true);
  app.listeners.pointerup({ pointerType: "touch", target: { closest: () => null } });
  assert.equal(visible, false);
});

test("資産・収入・固定費のフォーカス欄も縮んだ表示領域へスクロールする", () => {
  const app = setup();
  const panel = { scrollTop: 0, contains: () => true,
    getBoundingClientRect: () => ({ bottom: 300 }), querySelector: () => null };
  const field = { closest: () => panel, matches: () => true, getBoundingClientRect: () => ({ bottom: 370 }) };
  app.context.document.activeElement = field;
  app.run("updateExpenseViewport()");
  assert.equal(panel.scrollTop, 82);
  app.run("salarySaveTimer = 1; formDirty = false");
  assert.equal(app.run("localEditNeedsProtection()"), true, "給与の自動保存待ちも同期の再描画から保護する");
});

test("外貨は金額欄にそのまま入れ、レートか円の金額があれば円にし、なければ円換算待ちで保存する", async () => {
  const app = setup();
  app.run('openExpenseSheet("2026-10-05")');
  Object.assign(app.form.values, { amount: "25.40", currency: "USD", exchangeRate: "152.3", yenAmount: "", description: "ホテルの朝食" });
  assert.equal(await app.run("saveExpense(testForm)"), true);
  const breakfast = app.remote().expenses.find((item) => item.description === "ホテルの朝食");
  assert.deepEqual([breakfast.amount, breakfast.currency, breakfast.foreignAmount, breakfast.exchangeRate], [3868, "USD", 25.4, 152.3]);
  assert.equal(app.remote().settings.lastExchangeRates.USD, 152.3, "次回用にレートを覚える");

  // 旅行中のメモ：外貨の金額だけで保存できる（円は0円として扱い、あとで換算する）
  app.run('openExpenseSheet("2026-10-06")');
  Object.assign(app.form.values, { amount: "12.5", currency: "USD", exchangeRate: "", yenAmount: "", description: "タクシー" });
  assert.equal(await app.run("saveExpense(testForm)"), true);
  const taxi = app.remote().expenses.find((item) => item.description === "タクシー");
  assert.deepEqual([taxi.amount, taxi.foreignAmount, taxi.exchangeRate], [0, 12.5, null]);

  // カード明細の円の金額を入れると、それを使い、レートを逆算する
  app.run('openExpenseSheet("2026-10-07")');
  Object.assign(app.form.values, { amount: "30", currency: "USD", exchangeRate: "150", yenAmount: "4,700", description: "美術館" });
  app.form.values.yenAmount = "-4700";
  const writesBeforeMismatch = app.writes.length;
  await app.run("saveExpense(testForm)");
  assert.match(app.field("error").textContent, /符号をそろえて/);
  assert.equal(app.writes.length, writesBeforeMismatch);
  app.form.values.yenAmount = "4,700";
  assert.equal(await app.run("saveExpense(testForm)"), true);
  const museum = app.remote().expenses.find((item) => item.description === "美術館");
  assert.deepEqual([museum.amount, museum.exchangeRate], [4700, 156.6667]);

  app.run("mobileExpenseSheetOpen = false; render()");
  assert.match(app.root.innerHTML, /USD 25\.40/);
  assert.match(app.root.innerHTML, /円換算待ち/);
  // 円だけの支出には外貨の情報を付けない
  app.run('openExpenseSheet("2026-10-08")');
  Object.assign(app.form.values, { amount: "1200", currency: "JPY", exchangeRate: "", yenAmount: "", description: "コンビニ" });
  assert.equal(await app.run("saveExpense(testForm)"), true);
  assert.equal(app.remote().expenses.find((item) => item.description === "コンビニ").currency, undefined);
});


test("通貨の表示設定は保存され、新規入力と外貨の編集に反映される", async () => {
  const app = setup();
  const options = (markup) => [...markup.matchAll(/data-pick-currency="([A-Z]+)"/g)].map((match) => match[1]);
  assert.equal(options(app.run("currencyControl({})")).length, 18, "旧データでは全通貨を表示");
  app.context.window.localStorage = { getItem: () => "GBP" };
  const save = (currency) => app.listeners.submit({
    preventDefault() {},
    target: { id: "expense-currency-settings", values: { currency } }
  });
  await save(["USD", "TWD", "TWD", "JPY", "XYZ"]);
  assert.deepEqual(app.remote().settings.visibleExpenseCurrencies, ["USD", "TWD"]);
  for (const sheet of [true, false]) {
    assert.deepEqual(options(app.run(`expenseForm(${sheet})`)), ["JPY", "USD", "TWD"]);
  }
  assert.equal(app.run("preferredCurrency()"), "JPY", "非表示の前回通貨は新規入力に使わない");
  const edit = app.run('currencyControl({ currency: "GBP" })');
  assert.deepEqual(options(edit), ["JPY", "USD", "GBP", "TWD"]);
  assert.match(edit, /data-pick-currency="GBP" aria-selected="true"/);
  await save([]);
  assert.deepEqual(options(app.run("currencyControl({})")), ["JPY"]);
});

test("PCの保存を再試行でき、既存支出の固定費との紐付けと精算対象外を保持する", async () => {
  const app = setup();
  const existing = { id: "existing", targetMonth: "2026-10", recurringExpenseId: "fixed-a", expenseType: "shared", includeInSettlement: false };
  app.addRemote(existing);
  app.context.testExisting = existing;
  app.run('view = "add"; state.expenses.push(testExisting); lastSavedState = cloneState(state); storageInfo.updatedAt = "other-device"; editingId = "existing"');
  app.setFail(true);
  assert.equal(await app.run("saveExpense(testForm)"), false);
  assert.equal(app.run("view"), "add");
  assert.equal(app.run("editingId"), "existing");
  assert.match(app.field("error").textContent, /入力内容は残っています/);

  app.setFail(false);
  assert.equal(await app.run("saveExpense(testForm)"), true);
  assert.equal(app.remote().expenses[0].recurringExpenseId, "fixed-a");
  assert.equal(app.remote().expenses[0].includeInSettlement, false);
});

test("同期とバックアップ一覧の遅い応答は、保存済みstateの版を巻き戻さない", async () => {
  const app = setup();
  const stale = { state: clone(app.remote()), storage: { updatedAt: "old-poll" } };
  let respond;
  app.context.loadState = () => new Promise((resolve) => { respond = resolve; });
  const poll = app.run("refreshSharedState(true)");
  app.run('state.settings.rounding = "ceil"');
  await app.run('commit("", null, false)');
  respond(stale);
  await poll;
  assert.equal(app.run("state.settings.rounding"), "ceil");
  assert.equal(app.run("storageInfo.updatedAt"), "v1");

  app.context.listBackups = async () => ({ backups: [], storage: { updatedAt: "old-backups", autoBackupCount: 2 } });
  await app.run("refreshBackups()");
  assert.equal(app.run("storageInfo.updatedAt"), "v1");
  assert.equal(app.run("storageInfo.autoBackupCount"), 2);
});

test("メンバー全員の負担割合が0の設定を保存しない", async () => {
  const app = setup();
  await app.listeners.submit({
    preventDefault() {},
    target: { id: "member-settings", values: { name_member_a: "A", name_member_b: "B", share_member_a: "0", share_member_b: "0" } }
  });
  assert.equal(app.writes.length, 0);
  assert.deepEqual(app.remote().months[0].shares, { member_a: 1, member_b: 1 });
});

test("表示月はブラウザに保存し、同期と家計簿の保存から独立する", async () => {
  const values = new Map();
  const localStorage = { getItem: (key) => values.get(key), setItem: (key, value) => values.set(key, value) };
  const pc = setup(localStorage);
  const phone = setup();
  const click = (app, dataset) => app.listeners.click({ target: { closest: () => ({ dataset }) } });

  await click(pc, { monthShift: "1" });
  assert.equal(pc.run("displayedMonth()"), "2026-11");
  assert.equal(phone.run("displayedMonth()"), "2026-10");
  assert.equal(pc.writes.length, 0);
  assert.equal(setup(localStorage).run("displayedMonth()"), "2026-11");

  pc.context.loadState = async () => ({
    state: { ...clone(pc.remote()), selectedMonth: "2026-09" }, storage: { updatedAt: "remote-change" }
  });
  await pc.run("refreshSharedState(true)");
  assert.equal(pc.run("displayedMonth()"), "2026-11");
  assert.equal(pc.run("state.selectedMonth"), "2026-09");

  const newTab = setup(localStorage);
  await click(newTab, { startMonth: "new" });
  assert.equal(newTab.remote().months.at(-1).key, "2026-11");
  assert.equal(newTab.remote().selectedMonth, "2026-10");
});

test("支出管理を最初に開くときと30分以上離れたあとに今日を選び、短時間の復帰や入力中は選択を保つ", async () => {
  const thirtyMinutes = 30 * 60_000;
  let now = Date.parse("2026-12-10T12:00:00+09:00");
  const app = setup(undefined, {
    today: () => "2026-12-10",
    Date: class extends Date { static now() { return now; } }
  });
  app.run('createMonth(state, "2026-11"); createMonth(state, "2026-12"); view = "home";');
  const click = (dataset) => app.listeners.click({ target: { closest: () => ({ dataset }) } });
  const selectedDate = () => app.root.innerHTML.match(/class="calendar-day [^"]*is-selected" data-expense-date="([^"]+)"/)?.[1];

  await click({ view: "expenses" });
  assert.equal(selectedDate(), "2026-12-10");
  await click({ monthShift: "-1" });
  await click({ calendarMode: "details" });
  await click({ expenseDate: "2026-11-06" });
  await click({ view: "home" });
  now += thirtyMinutes - 1_000;
  await click({ view: "expenses" });
  assert.equal(selectedDate(), "2026-11-06");

  await click({ view: "home" });
  now += thirtyMinutes;
  await click({ view: "expenses" });
  assert.equal(selectedDate(), "2026-12-10");

  await click({ view: "history" });
  now += thirtyMinutes;
  await click({ openMonth: "2026-11" });
  assert.equal(selectedDate(), "2026-11-01");
  app.context.document.hidden = true;
  app.listeners.visibilitychange();
  now += thirtyMinutes;
  app.context.document.hidden = false;
  app.listeners.visibilitychange();
  assert.equal(selectedDate(), "2026-12-10");

  app.run('openExpenseSheet("2026-12-02")');
  app.windowListeners.pagehide();
  now += thirtyMinutes;
  app.windowListeners.pageshow({ persisted: true });
  assert.equal(selectedDate(), "2026-12-02");
  assert.equal(app.run("mobileExpenseSheetOpen"), true);
});

test("追加監査の回帰確認：スマホ日付・対象年月変更、過去評価日の資産推移、給与自動保存、カンマ入力カーソル、支出サマリー", async () => {
  const app = setup();
  app.run('createMonth(state, "2026-11")');

  // B-2: スマホシートで支払日・対象年月を変更して保存できる
  app.run('openExpenseSheet("2026-10-28")');
  assert.match(app.root.innerHTML, /type="date" name="paymentDate" value="2026-10-28"/);
  assert.match(app.root.innerHTML, /type="month" name="targetMonth" value="2026-10"/);
  Object.assign(app.form.values, { paymentDate: "2026-10-28", targetMonth: "2026-11", amount: "85000", categoryId: "category_1", description: "11月分家賃" });
  assert.equal(await app.run("saveExpense(testForm)"), true);
  assert.equal(app.remote().expenses.at(-1).targetMonth, "2026-11");
  assert.equal(app.run("displayedMonth()"), "2026-11");

  // D-5 (1, 2): 支出管理サマリーは「A → B」の順で、共通支出と個人支出を区別する
  app.run('state.expenses.push({ id: "p_b", targetMonth: "2026-11", paymentDate: "2026-11-02", payerId: "member_b", amount: 3000, categoryId: "category_5", description: "個人ランチ", memo: "", expenseType: "personal", includeInSettlement: false, deletedAt: null }); render()');
  const summaryHtml = app.root.innerHTML.split('<div class="list-summary">')[1].split("</div></div>")[0];
  assert.ok(summaryHtml.indexOf("Aの共通支出") < summaryHtml.indexOf("Bの共通支出"));
  assert.match(summaryHtml, /個人 ￥3,000/);
  assert.match(summaryHtml, /個人を含めた合計 ￥88,000/);
  assert.doesNotMatch(summaryHtml, /負担割合/);

  // B-3: 過去の評価日で資産を後から追加しても、過去日の総額に現在口座の残高が混ざらない
  app.run(`
    state.assetAccounts = [
      { id: "acc_a", memberId: "member_a", name: "銀行A", type: "現金", balance: 5000000, asOfDate: "2026-12-01" },
      { id: "acc_b", memberId: "member_b", name: "証券B", type: "証券", balance: 4000000, asOfDate: "2026-12-01" },
      { id: "acc_old", memberId: "member_a", name: "財布", type: "現金", balance: 20000, asOfDate: "2026-11-15" }
    ];
    state.assetSnapshots = [
      { id: "s1", accountId: "acc_a", balance: 5000000, totalBalance: 5000000, recordedDate: "2026-12-01", recordedAt: "2026-12-01T10:00:00Z" },
      { id: "s2", accountId: "acc_b", balance: 4000000, totalBalance: 9000000, recordedDate: "2026-12-01", recordedAt: "2026-12-01T10:01:00Z" },
      { id: "s3", accountId: "acc_old", balance: 20000, totalBalance: 9020000, recordedDate: "2026-11-15", recordedAt: "2026-12-10T10:00:00Z" }
    ];
  `);
  const records = app.run("assetTrendRecords()");
  assert.deepEqual(Array.from(records, (item) => [item.date, item.total]), [["2026-11-15", 20000], ["2026-12-01", 9020000]]);

  // B-7: 非表示にしたカテゴリを使う固定費テンプレートの編集でも元のカテゴリが維持される
  app.run(`
    state.categories.find((c) => c.id === "category_2").isActive = false;
    state.recurringExpenses.push({ id: "rec_water", name: "水道代", amount: 4200, dayOfMonth: 25, payerId: "member_a", categoryId: "category_2", expenseType: "shared", isActive: true });
    editingRecurringId = "rec_water";
    recurringModalOpen = true;
    view = "recurring";
    render();
  `);
  assert.match(app.root.innerHTML, /<option value="category_2" selected>水道<\/option>/);
  assert.match(app.root.innerHTML, /name="amount"[^>]*data-money-grouped value="4,200"/);
  app.run("recurringModalOpen = false; editingRecurringId = null;");

  // B-5: 給与の入力は formDirty の破棄確認を出さず、月移動時に元の月へ保存する
  let asked = 0;
  app.context.confirm = () => { asked++; return false; };
  const salaryError = { textContent: "" };
  const salaryForm = {
    id: "salary-form",
    dataset: { targetMonth: "2026-11" },
    values: { salary_member_a: "350,000", bonus_member_a: "0", salary_member_b: "280,000", bonus_member_b: "0" },
    closest: (selector) => selector === "#salary-form" || selector === "form" ? salaryForm : null,
    querySelector: () => salaryError
  };
  const origQuery = app.context.document.querySelector;
  app.context.document.querySelector = (selector) => selector === "#salary-form" ? salaryForm : origQuery(selector);
  app.run('view = "salary";');
  app.listeners.input({ target: { matches: () => false, removeAttribute() {}, closest: (selector) => salaryForm.closest(selector) }, isComposing: false });
  app.run("salarySaveTimer = 99;");
  assert.equal(app.run("formDirty"), false);
  await app.listeners.click({ target: { closest: () => ({ dataset: { monthShift: "1" } }) } });
  assert.equal(asked, 0);
  assert.equal(app.run("displayedMonth()"), "2026-12");
  assert.equal(app.remote().salaries.find((s) => s.targetMonth === "2026-11" && s.memberId === "member_a")?.amount, 350000);

  // D-3: 3桁カンマ入力の途中桁編集でカーソル位置を維持する
  let caretPos = null;
  const groupedInput = {
    value: "2,3500,000",
    selectionStart: 4,
    selectionEnd: 4,
    matches: (selector) => selector === "[data-money-input]" || selector === "[data-money-grouped]",
    setSelectionRange(start) { caretPos = start; }
  };
  app.context.document.activeElement = groupedInput;
  app.context.groupedInput = groupedInput;
  app.run("normalizeMoneyField(groupedInput)");
  assert.equal(groupedInput.value, "23,500,000");
  assert.equal(caretPos, 4);
});
