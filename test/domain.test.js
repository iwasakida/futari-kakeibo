import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateAssetTotals, calculateCashFlowSummary, calculateChartScale, calculateLineChart, calculateSalaryTotals,
  calculateMultiLineChart, calculateSettlement, calculateTrendSummary,
  duplicateOf, expenseMatchesCategory, roundShare,
  monthCalendarDays, normalizeNumericInput, parseNumericInput, shiftMonth, validateExpense
} from "../js/domain.js";
import { applyCategorySplit, seedState } from "../js/store.js";

const members = [
  { id: "a", name: "A" },
  { id: "b", name: "B" }
];

test("貼り付けた円表記と四則計算を安全に金額へ変換する", () => {
  for (const [input, expected] of [
    ["￥1099", 1099], ["1099円", 1099], [" ¥１，０９９ 円\n", 1099],
    ["1000+999", 1999], ["1000+100+100-50", 1150], ["１０００＋１００−５０円", 1050],
    ["￥1,000+999円", 1999], ["-1000+50", -950], ["1000×2÷4", 500],
    ["100+12*3", 136], ["120÷3-5×2", 30], ["", 0]
  ]) assert.equal(parseNumericInput(input), expected, input);
  for (const input of ["1000+", "1000--50", "1000×", "1000÷0", "1e3", "NaN", "Infinity", "alert(1)", "金額1099円", "9007199254740992", "9007199254740992-9007199254740992"])
    assert.ok(Number.isNaN(parseNumericInput(input)), input);
  assert.ok(validateExpense({ amount: NaN }).some((message) => message.includes("式の最後は数字")));
});
const shared = (payerId, amount, extra = {}) => ({
  id: `${payerId}-${amount}`, payerId, amount, expenseType: "shared",
  includeInSettlement: true, deletedAt: null, ...extra
});

test("金額欄の全角数字と記号を半角へ変換して数値化する", () => {
  assert.equal(normalizeNumericInput("－１２３，４５６．７"), "-123,456.7");
  assert.equal(parseNumericInput("－１２３，４５６"), -123456);
});

test("グラフの目盛りを最大値に応じたキリのいい金額にする", () => {
  assert.deepEqual(calculateChartScale(45000), { min: 0, max: 60000, lines: [20000, 40000, 60000] });
  assert.deepEqual(calculateChartScale(12000), { min: 0, max: 15000, lines: [5000, 10000, 15000] });
});

test("推移グラフの今月・前月比・期間平均を計算する", () => {
  assert.deepEqual(calculateTrendSummary([
    { amount: 10000 }, { amount: 8240 }
  ]), { current: 8240, change: -1760, average: 9120 });
});

test("給与・支出から収支と貯蓄率を計算する", () => {
  assert.deepEqual(calculateCashFlowSummary({ salary: 1280000, expense: 320000 }), {
    salary: 1280000, expense: 320000, balance: 960000, savingsRate: 75
  });
  assert.equal(calculateCashFlowSummary({ expense: 1000 }).savingsRate, null);
});

test("資産折れ線は0件・1件・2件でも座標が崩れない", () => {
  assert.deepEqual(calculateLineChart([]).points, []);
  assert.equal(calculateLineChart([8000000]).points[0].x, 50);
  assert.deepEqual(calculateLineChart([5000000, 8000000]).points.map((point) => point.x), [4, 96]);
});

test("資産折れ線の縦軸は値の範囲に絞り、きりのよい目盛りを引く", () => {
  const chart = calculateLineChart([3600000, 4600000, 5100000, 4900000, 4700000]);
  assert.ok(chart.min > 0 && chart.min <= 3600000, "0円から始めない");
  assert.ok(chart.max >= 5100000);
  assert.ok((chart.max - chart.min) / (5100000 - 3600000) < 1.6, "値の範囲に対して余白を取りすぎない");
  assert.ok(chart.lines.length >= 3 && chart.lines.length <= 6);
  for (const line of chart.lines) {
    assert.ok(line >= chart.min && line <= chart.max);
    assert.equal(line % 500000, 0);
  }
  for (const point of chart.points) assert.ok(point.y > 0 && point.y < 100, "点が枠に張り付かない");
});

test("旧・関連カテゴリの電気ガス支出も推移グラフへ含める", () => {
  const categories = [
    { id: "energy", name: "電気代" },
    { id: "other", name: "その他" },
    { id: "furniture", name: "家具・家電" }
  ];
  assert.equal(expenseMatchesCategory({ categoryId: "energy" }, categories, ["電気", "ガス"]), true);
  assert.equal(expenseMatchesCategory({ categoryId: "other", description: "電気・ガス 8月分" }, categories, ["電気", "ガス"]), true);
  assert.equal(expenseMatchesCategory({ categoryId: "furniture", description: "ガスコンロ" }, categories, ["電気", "ガス"]), false);
});

test("5:6の比率で、Bが多く支払うとA→Bになる", () => {
  const result = calculateSettlement(
    [shared("b", 140000), shared("a", 80000)],
    members,
    { a: 6, b: 5 }
  );
  assert.equal(result.total, 220000);
  assert.equal(result.obligations.b, 100000);
  assert.equal(result.obligations.a, 120000);
  assert.equal(result.fromMemberId, "a");
  assert.equal(result.toMemberId, "b");
  assert.equal(result.amount, 40000);
});

test("Aが多く支払うとB→Aになる", () => {
  const result = calculateSettlement(
    [shared("a", 150000), shared("b", 70000)],
    members,
    { a: 6, b: 5 }
  );
  assert.equal(result.fromMemberId, "b");
  assert.equal(result.toMemberId, "a");
  assert.equal(result.amount, 30000);
});

test("支払額と負担額が一致すると精算不要", () => {
  const result = calculateSettlement(
    [shared("a", 120000), shared("b", 100000)],
    members,
    { a: 6, b: 5 }
  );
  assert.equal(result.amount, 0);
  assert.equal(result.fromMemberId, null);
  assert.equal(result.toMemberId, null);
});

test("個人支出・除外・削除済みは精算に含まれない", () => {
  const result = calculateSettlement([
    shared("a", 11000),
    shared("b", 99999, { expenseType: "personal" }),
    shared("b", 99999, { includeInSettlement: false }),
    shared("b", 99999, { deletedAt: "2026-01-01" })
  ], members, { a: 6, b: 5 });
  assert.equal(result.total, 11000);
});

test("丸め方式を選択でき、合計額は必ず一致する", () => {
  assert.equal(roundShare(10.5, "round"), 11);
  assert.equal(roundShare(10.9, "floor"), 10);
  assert.equal(roundShare(10.1, "ceil"), 11);
  for (const rounding of ["round", "floor", "ceil"]) {
    const result = calculateSettlement([shared("a", 101)], members, { a: 6, b: 5 }, rounding);
    assert.equal(Object.values(result.obligations).reduce((sum, value) => sum + value, 0), 101);
  }
});

test("月を年境界をまたいで移動できる", () => {
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
});

test("月間カレンダーは月末・うるう年・6週の配置を正しく返す", () => {
  const leap = monthCalendarDays("2028-02");
  assert.equal(leap.length, 35);
  assert.equal(leap.filter((item) => item.inMonth).length, 29);
  assert.equal(leap.find((item) => item.inMonth && item.day === 1).date, "2028-02-01");
  assert.equal(leap.find((item) => item.inMonth && item.day === 29).date, "2028-02-29");

  const yearEnd = monthCalendarDays("2026-12");
  assert.equal(yearEnd.find((item) => item.inMonth && item.day === 31).date, "2026-12-31");
  assert.equal(yearEnd.at(-1).date, "2027-01-02");

  const sixWeeks = monthCalendarDays("2026-08");
  assert.equal(sixWeeks.length, 42);
  assert.equal(sixWeeks.filter((item) => item.inMonth).length, 31);
});

test("0円や必須項目不足を拒否する", () => {
  const errors = validateExpense({ amount: 0 });
  assert.ok(errors.length >= 6);
  assert.ok(errors.includes("金額は0円以外で入力してください"));
});

test("調整・返金用の負の金額を登録できる", () => {
  const errors = validateExpense({
    paymentDate: "2025-11-01",
    targetMonth: "2025-11",
    payerId: "member_b",
    categoryId: "category_12",
    expenseType: "shared",
    amount: -70000
  });
  assert.deepEqual(errors, []);
});

test("選択月の給与をメンバー別・世帯合計で集計する", () => {
  const salaries = [
    { targetMonth: "2026-06", memberId: "a", amount: 320000, bonusAmount: 100000 },
    { targetMonth: "2026-06", memberId: "b", amount: 280000, bonusAmount: 50000 },
    { targetMonth: "2026-05", memberId: "a", amount: 300000 }
  ];
  const result = calculateSalaryTotals(salaries, members, "2026-06");
  assert.deepEqual(result.salaryByMember, { a: 320000, b: 280000 });
  assert.deepEqual(result.bonusByMember, { a: 100000, b: 50000 });
  assert.deepEqual(result.byMember, { a: 420000, b: 330000 });
  assert.equal(result.total, 750000);
});

test("現在の資産を種類別・総額で集計する", () => {
  const result = calculateAssetTotals([
    { type: "普通預金", memberId: "a", balance: 500000, deletedAt: null },
    { type: "証券", memberId: "b", balance: 800000, deletedAt: null },
    { type: "普通預金", memberId: "a", balance: 200000, deletedAt: null },
    { type: "現金", balance: 99999, deletedAt: "2026-01-01" }
  ]);
  assert.deepEqual(result.byType, { 普通預金: 700000, 証券: 800000 });
  assert.deepEqual(result.byMember, { a: 700000, b: 800000 });
  assert.equal(result.total, 1500000);
});

test("同日・同額・同内容を重複候補として検出する", () => {
  const old = { id: "old", paymentDate: "2026-06-01", amount: 1000, description: "スーパー", deletedAt: null };
  const fresh = { id: "new", paymentDate: "2026-06-01", amount: 1000, description: " スーパー " };
  assert.equal(duplicateOf(fresh, [old]), old);
});

test("旧分類と誤分類の電気・ガスを修復する", () => {
  const state = seedState();
  state.categories = [
    { id: "old_utility", name: "水道光熱費", isActive: true, displayOrder: 1 },
    { id: "rent", name: "家賃", isActive: true, displayOrder: 2 }
  ];
  state.expenses = [
    { id: "water", categoryId: "old_utility", description: "水道 2ヶ月分" },
    { id: "energy", categoryId: "old_utility", description: "電気・ガス3月分" },
    { id: "unlabeled", categoryId: "old_utility", description: "8月分" },
    { id: "wrong_category", categoryId: "rent", description: "電気・ガス", amount: 8089 }
  ];
  state.categoryMigrationVersion = 2;
  applyCategorySplit(state);
  const waterCategory = state.categories.find((item) => item.name === "水道");
  const energyCategory = state.categories.find((item) => item.name === "電気・ガス");
  assert.equal(state.categories.find((item) => item.id === "old_utility").isActive, false);
  assert.equal(state.expenses[0].categoryId, waterCategory.id);
  assert.equal(state.expenses[1].categoryId, energyCategory.id);
  assert.equal(state.expenses[2].categoryId, energyCategory.id);
  assert.equal(state.expenses[3].categoryId, energyCategory.id);
  assert.equal(state.categoryMigrationVersion, 3);
});

test("合計とふたり別の資産推移を同じ目盛りで描く", () => {
  const total = [8500000, 9500000, 9500000];
  const a = [3600000, 4600000, 4800000];
  const b = [4900000, 4900000, 4700000];
  const chart = calculateMultiLineChart([total, a, b]);
  assert.equal(chart.series.length, 3);
  assert.ok(chart.min <= Math.min(...a, ...b), "ふたり別の線も目盛りの範囲内");
  assert.ok(chart.max >= Math.max(...total));
  for (const points of chart.series) {
    assert.deepEqual(points.map((point) => point.x), [4, 50, 96]);
    for (const point of points) assert.ok(point.y >= 0 && point.y <= 100);
  }
  // 同じ金額は同じ高さ、多いほうが上
  assert.ok(chart.series[0][2].y > chart.series[1][2].y);
  assert.ok(chart.series[1][2].y > chart.series[2][2].y);
  assert.equal(chart.series[2][0].y, chart.series[2][1].y);
});

test("外貨の支出は、円換算待ち（0円）同士でも外貨の金額が違えば重複扱いにしない", () => {
  const base = { id: "a", paymentDate: "2026-11-16", description: "", amount: 0, currency: "THB", foreignAmount: 1, exchangeRate: null };
  const other = { ...base, id: "b", foreignAmount: 10000 };
  assert.equal(duplicateOf(other, [base]), undefined);
  assert.equal(duplicateOf({ ...base, id: "c" }, [base])?.id, "a", "同じ通貨・同じ金額なら重複の確認を出す");
  assert.equal(duplicateOf({ id: "d", paymentDate: "2026-11-16", description: "", amount: 0 }, [base]), undefined, "円と外貨は別物");
});
