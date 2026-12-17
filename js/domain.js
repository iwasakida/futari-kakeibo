// @ts-check

export const DEFAULT_CATEGORIES = [
  "家賃", "水道", "電気・ガス", "通信費", "食費", "日用品", "家具・家電",
  "交通費", "医療費", "娯楽", "旅行", "冠婚葬祭", "その他"
];

export const yen = (value) =>
  new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY", maximumFractionDigits: 0 }).format(value || 0);

export const monthLabel = (key) => {
  const [year, month] = key.split("-").map(Number);
  return `${year}年${month}月`;
};

export const shiftMonth = (key, amount) => {
  const [year, month] = key.split("-").map(Number);
  const date = new Date(year, month - 1 + amount, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
};

export function monthCalendarDays(key) {
  const [year, month] = key.split("-").map(Number);
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cellCount = Math.ceil((firstWeekday + lastDay) / 7) * 7;
  return Array.from({ length: cellCount }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1, index - firstWeekday + 1));
    const dateYear = date.getUTCFullYear();
    const dateMonth = date.getUTCMonth() + 1;
    return {
      date: `${dateYear}-${String(dateMonth).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`,
      day: date.getUTCDate(),
      inMonth: dateYear === year && dateMonth === month
    };
  });
}

export const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

export const uid = (prefix = "id") =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export const normalizeNumericInput = (value) => String(value ?? "")
  .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xFEE0))
  .replaceAll("，", ",")
  .replaceAll("．", ".")
  .replace(/[－−]/g, "-")
  .replaceAll("＋", "+")
  .replace(/[×＊]/g, "*")
  .replace(/[÷／]/g, "/")
  .replace(/[¥￥円\s]/g, "");

export function parseNumericInput(value) {
  const expression = normalizeNumericInput(value).replaceAll(",", "");
  if (!expression) return 0;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[+*/-](?:\d+(?:\.\d*)?|\.\d+))*$/.test(expression)) return NaN;
  const total = expression.match(/[+-]?[^+-]+/g).reduce((sum, term) => {
    const parts = term.split(/([*/])/);
    let amount = Number(parts[0]);
    if (Math.abs(amount) > Number.MAX_SAFE_INTEGER) return NaN;
    for (let index = 1; index < parts.length; index += 2) {
      const operand = Number(parts[index + 1]);
      if (Math.abs(operand) > Number.MAX_SAFE_INTEGER) return NaN;
      amount = parts[index] === "*" ? amount * operand : amount / operand;
      if (!Number.isFinite(amount) || Math.abs(amount) > Number.MAX_SAFE_INTEGER) return NaN;
    }
    const next = sum + amount;
    return Math.abs(next) <= Number.MAX_SAFE_INTEGER ? next : NaN;
  }, 0);
  return Number.isFinite(total) && Math.abs(total) <= Number.MAX_SAFE_INTEGER ? total : NaN;
}

export function calculateChartScale(maxValue) {
  const dataMax = Math.max(1, Number(maxValue) || 0);
  const roughStep = dataMax / 2;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const normalized = roughStep / magnitude;
  const niceFactor = [1, 2, 5, 10].reduce((best, factor) =>
    Math.abs(factor - normalized) < Math.abs(best - normalized) ? factor : best
  );
  const step = niceFactor * magnitude;
  const max = Math.max(step * 2, Math.ceil(dataMax / step) * step);
  return { min: 0, max, lines: Array.from({ length: max / step }, (_, index) => step * (index + 1)) };
}

export function calculateTrendSummary(records) {
  const amounts = records.map((item) => Number(item.amount) || 0);
  const current = amounts.at(-1) || 0;
  return {
    current,
    change: current - (amounts.at(-2) || 0),
    average: Math.round(amounts.reduce((sum, amount) => sum + amount, 0) / Math.max(amounts.length, 1))
  };
}

export function calculateCashFlowSummary(record = {}) {
  const salary = Number(record.salary) || 0;
  const expense = Number(record.expense) || 0;
  const balance = salary - expense;
  return { salary, expense, balance, savingsRate: salary ? balance / salary * 100 : null };
}

export function calculateLineChart(values) {
  const amounts = values.map(Number).filter(Number.isFinite);
  if (!amounts.length) return { min: 0, max: 1, lines: [], points: [] };
  const dataMin = Math.min(...amounts);
  const dataMax = Math.max(...amounts);
  const span = Math.max(dataMax - dataMin, dataMax * .1, 1);
  const step = calculateChartScale(span).lines[0];
  // 値の範囲に合わせて縦軸を絞る（0円から始めない）。端の点が枠に張り付かないよう少し余白を取る
  const padding = span * .05;
  const min = Math.max(0, Math.floor((dataMin - padding) / step) * step);
  const max = Math.max(min + step, Math.ceil((dataMax + padding) / step) * step);
  const range = max - min;
  // 目盛りはきりのよい金額に引き、多すぎるときは間引く
  const lineStep = (max - min) / step > 5 ? step * 2 : step;
  const lines = [];
  for (let amount = Math.ceil(min / lineStep) * lineStep; amount <= max; amount += lineStep) lines.push(amount);
  return {
    min,
    max,
    lines,
    points: amounts.map((amount, index) => ({
      x: amounts.length === 1 ? 50 : 4 + index / (amounts.length - 1) * 92,
      y: (amount - min) / range * 100
    }))
  };
}

/**
 * 複数の折れ線を同じ目盛りで描くための座標を返す（例：合計・A・Bの資産推移）。
 * @param {number[][]} seriesList
 * @param {number[]} [positions] 横軸の位置（%）。省略時は等間隔。
 */
export function calculateMultiLineChart(seriesList, positions) {
  const scale = calculateLineChart(seriesList.flat());
  const range = scale.max - scale.min;
  return {
    min: scale.min,
    max: scale.max,
    lines: scale.lines,
    series: seriesList.map((values) => values.map((amount, index) => ({
      x: positions?.[index] ?? (values.length === 1 ? 50 : 4 + index / (values.length - 1) * 92),
      y: (Number(amount) - scale.min) / range * 100
    })))
  };
}

export function expenseMatchesCategory(expense, categories, keywords) {
  const categoryName = categories.find((item) => item.id === expense.categoryId)?.name || "";
  const matches = (text) => keywords.some((keyword) => text.includes(keyword));
  return matches(categoryName)
    || (["", "その他", "水道光熱費"].includes(categoryName) && matches(expense.description || ""));
}

export function roundShare(value, mode = "round") {
  if (mode === "floor") return Math.floor(value);
  if (mode === "ceil") return Math.ceil(value);
  return Math.round(value);
}

export function calculateSettlement(expenses, members, shares, rounding = "round") {
  const active = expenses.filter((item) =>
    !item.deletedAt && item.expenseType === "shared" && item.includeInSettlement !== false
  );
  const paid = Object.fromEntries(members.map((member) => [member.id, 0]));
  active.forEach((item) => { paid[item.payerId] = (paid[item.payerId] || 0) + Number(item.amount); });
  const total = Object.values(paid).reduce((sum, value) => sum + value, 0);
  const totalShares = members.reduce((sum, member) => sum + Number(shares[member.id] || 0), 0);
  const obligations = {};
  let allocated = 0;
  members.forEach((member, index) => {
    const raw = totalShares ? total * Number(shares[member.id] || 0) / totalShares : 0;
    const amount = index === members.length - 1 ? total - allocated : roundShare(raw, rounding);
    obligations[member.id] = amount;
    allocated += amount;
  });
  const balances = Object.fromEntries(members.map((member) => [
    member.id, (paid[member.id] || 0) - (obligations[member.id] || 0)
  ]));
  const creditor = members.reduce((best, member) => balances[member.id] > balances[best.id] ? member : best, members[0]);
  const debtor = members.reduce((best, member) => balances[member.id] < balances[best.id] ? member : best, members[0]);
  const amount = Math.max(0, balances[creditor?.id] || 0);
  return {
    total, paid, obligations, balances,
    amount,
    fromMemberId: amount > 0 ? debtor?.id : null,
    toMemberId: amount > 0 ? creditor?.id : null
  };
}

// 外貨の支出は通貨と外貨の金額で比べる（円換算待ちはどれも0円なので、円で比べると別の支出まで重複扱いになる）
const amountKey = (expense) => (expense.currency && expense.currency !== "JPY"
  ? `${expense.currency}:${Number(expense.foreignAmount)}` : `JPY:${Number(expense.amount)}`);

export function duplicateOf(expense, expenses) {
  const normalized = (expense.description || "").trim().toLowerCase();
  return expenses.find((item) =>
    !item.deletedAt &&
    item.id !== expense.id &&
    item.paymentDate === expense.paymentDate &&
    amountKey(item) === amountKey(expense) &&
    (item.description || "").trim().toLowerCase() === normalized
  );
}

/** 外貨の金額だけ入れて、まだ円に換算していない支出（円の集計では0円） */
export const isPendingForeignExpense = (expense) => Boolean(expense?.currency && expense.currency !== "JPY"
  && Number.isFinite(Number(expense.foreignAmount)) && Number(expense.foreignAmount) !== 0 && !expense.exchangeRate);

export function validateExpense(expense) {
  const errors = [];
  if (!expense.paymentDate) errors.push("支払日は必須です");
  if (!expense.targetMonth) errors.push("対象年月は必須です");
  if (!expense.payerId) errors.push("支払った人を選んでください");
  if (!expense.categoryId) errors.push("カテゴリを選んでください");
  if (!["shared", "personal"].includes(expense.expenseType)) errors.push("支出区分を選んでください");
  if (!Number.isFinite(Number(expense.amount))) errors.push("金額の形式を確認してください（数字と＋・−・×・÷で入力し、式の最後は数字にしてください）");
  else if (Number(expense.amount) === 0 && !isPendingForeignExpense(expense)) errors.push("金額は0円以外で入力してください");
  return errors;
}

export function calculateSalaryTotals(salaries, members, targetMonth) {
  const salaryByMember = Object.fromEntries(members.map((member) => [member.id, 0]));
  const bonusByMember = Object.fromEntries(members.map((member) => [member.id, 0]));
  salaries
    .filter((salary) => salary.targetMonth === targetMonth)
    .forEach((salary) => {
      salaryByMember[salary.memberId] = (salaryByMember[salary.memberId] || 0) + Number(salary.amount || 0);
      bonusByMember[salary.memberId] = (bonusByMember[salary.memberId] || 0) + Number(salary.bonusAmount || 0);
    });
  const byMember = Object.fromEntries(members.map((member) => [
    member.id, salaryByMember[member.id] + bonusByMember[member.id]
  ]));
  return {
    salaryByMember,
    bonusByMember,
    byMember,
    total: Object.values(byMember).reduce((sum, amount) => sum + amount, 0)
  };
}

export function calculateAssetTotals(accounts) {
  const active = accounts.filter((account) => !account.deletedAt);
  const byType = {};
  const byMember = {};
  active.forEach((account) => {
    byType[account.type] = (byType[account.type] || 0) + Number(account.balance || 0);
    const owner = account.memberId || "unassigned";
    byMember[owner] = (byMember[owner] || 0) + Number(account.balance || 0);
  });
  return {
    byType,
    byMember,
    total: Object.values(byType).reduce((sum, amount) => sum + amount, 0)
  };
}
