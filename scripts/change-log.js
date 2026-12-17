// 家計簿の保存前後を比べ、「誰がいつ何を変えたか」の記録を作る。
// 金額などは表示用の文字列にして残す（あとで名前やカテゴリが変わっても、当時の内容で読める）。

const yen = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) ? `${amount < 0 ? "-" : ""}¥${new Intl.NumberFormat("ja-JP").format(Math.abs(amount))}` : "";
};
const plain = (value) => (value === null || value === undefined || value === "" ? "（なし）" : String(value));

const IGNORED_FIELDS = new Set(["updatedAt", "createdAt", "householdMonthId", "includeInSettlement", "importedFromExcel", "shareSnapshot", "confirmationSnapshot"]);

function lookups(state) {
  const members = new Map((state?.members || []).map((item) => [item.id, item.shortName || item.name]));
  const categories = new Map((state?.categories || []).map((item) => [item.id, item.name]));
  return { member: (id) => members.get(id) || plain(id), category: (id) => categories.get(id) || plain(id) };
}

const foreign = (item) => item?.currency && item.currency !== "JPY" && Number.isFinite(Number(item.foreignAmount))
  ? `${item.currency} ${Number(item.foreignAmount).toLocaleString("en-US", ["KRW", "VND", "IDR"].includes(item.currency) ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "";

/** 区分ごとの「名前」「項目名」「値の書き方」 */
const AREAS = {
  expenses: {
    area: "支出",
    label: (item, look) => [look.category(item.categoryId), item.description, item.currency && item.currency !== "JPY" && !item.exchangeRate ? "円換算待ち" : yen(item.amount)].filter(Boolean).join(" ") + (foreign(item) ? `（${foreign(item)}）` : ""),
    fields: {
      amount: ["金額", yen], paymentDate: ["支払日", plain], targetMonth: ["対象年月", plain],
      payerId: ["支払った人", (value, look) => look.member(value)], categoryId: ["カテゴリ", (value, look) => look.category(value)],
      description: ["内容", plain], memo: ["メモ", plain], expenseType: ["区分", (value) => (value === "shared" ? "共通" : value === "personal" ? "個人" : plain(value))],
      currency: ["通貨", plain], foreignAmount: ["外貨金額", plain], exchangeRate: ["為替レート", plain], rateEstimated: ["レートの種類", (value) => (value ? "概算" : "確定")]
    }
  },
  salaries: {
    area: "給与",
    label: (item, look) => `${look.member(item.memberId)} ${item.targetMonth} ${yen(Number(item.amount || 0) + Number(item.bonusAmount || 0))}`,
    fields: { amount: ["給与", yen], bonusAmount: ["賞与", yen], targetMonth: ["対象年月", plain], memberId: ["受け取る人", (value, look) => look.member(value)] }
  },
  otherIncomes: {
    area: "その他の収入",
    label: (item, look) => `${look.member(item.memberId)} ${plain(item.name)} ${yen(item.amount)}`,
    fields: { amount: ["金額", yen], name: ["名前", plain], targetMonth: ["対象年月", plain], memberId: ["受け取る人", (value, look) => look.member(value)] }
  },
  assetAccounts: {
    area: "資産",
    label: (item, look) => `${look.member(item.memberId)} ${plain(item.name)} ${yen(item.balance)}`,
    fields: { balance: ["残高", yen], name: ["名前", plain], type: ["種類", plain], asOfDate: ["基準日", plain], memo: ["メモ", plain], memberId: ["持ち主", (value, look) => look.member(value)] }
  },
  recurringExpenses: {
    area: "固定費テンプレート",
    label: (item) => `${plain(item.name)} ${yen(item.amount)}`,
    fields: {
      name: ["名前", plain], amount: ["金額", yen], dayOfMonth: ["日", plain], payerId: ["支払う人", (value, look) => look.member(value)],
      categoryId: ["カテゴリ", (value, look) => look.category(value)], isActive: ["有効", (value) => (value ? "有効" : "停止")]
    }
  },
  categories: {
    area: "カテゴリ",
    label: (item) => plain(item.name),
    fields: { name: ["名前", plain], isActive: ["表示", (value) => (value ? "表示" : "非表示")], displayOrder: ["並び順", plain] }
  },
  members: {
    area: "メンバー",
    label: (item) => plain(item.shortName || item.name),
    fields: { name: ["名前", plain], shortName: ["表示名", plain], share: ["負担割合", plain], isActive: ["有効", (value) => (value ? "有効" : "停止")] }
  },
  months: {
    area: "月",
    label: (item) => plain(item.key),
    fields: {
      shares: ["負担割合", (value, look) => (value && typeof value === "object" ? Object.entries(value).map(([id, share]) => `${look.member(id)}${share}`).join("：") : plain(value))],
      memo: ["メモ", plain], status: ["状態", plain]
    }
  }
};

const SETTINGS_FIELDS = { rounding: ["端数処理", plain] };
const same = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

function recordChanges(config, before, after, lookBefore, lookAfter) {
  const changes = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (IGNORED_FIELDS.has(key) || key === "deletedAt" || key === "id" || same(before[key], after[key])) continue;
    const [label, format] = config.fields[key] || [key, plain];
    changes.push({ field: label, before: format(before[key], lookBefore), after: format(after[key], lookAfter) });
  }
  return changes;
}

/**
 * 保存前後の家計簿から変更記録を作る。
 * @returns {{ area: string, action: "add" | "update" | "delete" | "restore", recordId: string, label: string, changes: { field: string, before: string, after: string }[] }[]}
 */
export function diffStates(before, after) {
  const entries = [];
  const lookBefore = lookups(before);
  const lookAfter = lookups(after);
  for (const [key, config] of Object.entries(AREAS)) {
    const previous = new Map((before?.[key] || []).filter((item) => item?.id).map((item) => [item.id, item]));
    const next = new Map((after?.[key] || []).filter((item) => item?.id).map((item) => [item.id, item]));
    for (const [id, item] of next) {
      const old = previous.get(id);
      if (!old) {
        if (!item.deletedAt) entries.push({ area: config.area, action: "add", recordId: id, label: config.label(item, lookAfter), changes: [] });
        continue;
      }
      if (!old.deletedAt && item.deletedAt) {
        entries.push({ area: config.area, action: "delete", recordId: id, label: config.label(old, lookBefore), changes: [] });
        continue;
      }
      if (old.deletedAt && !item.deletedAt) {
        entries.push({ area: config.area, action: "restore", recordId: id, label: config.label(item, lookAfter), changes: [] });
        continue;
      }
      if (item.deletedAt) continue;
      const changes = recordChanges(config, old, item, lookBefore, lookAfter);
      if (changes.length) entries.push({ area: config.area, action: "update", recordId: id, label: config.label(item, lookAfter), changes });
    }
    for (const [id, old] of previous) {
      if (!next.has(id) && !old.deletedAt) entries.push({ area: config.area, action: "delete", recordId: id, label: config.label(old, lookBefore), changes: [] });
    }
  }
  const settingChanges = Object.entries(SETTINGS_FIELDS)
    .filter(([key]) => !same(before?.settings?.[key], after?.settings?.[key]))
    .map(([key, [label, format]]) => ({ field: label, before: format(before?.settings?.[key]), after: format(after?.settings?.[key]) }));
  if (settingChanges.length) entries.push({ area: "設定", action: "update", recordId: "settings", label: "設定", changes: settingChanges });
  return entries;
}
