// 家計簿に入力したデータ（支出・給与・収入・資産と資産推移・固定費・共有メモ）を、
// アプリがなくても読める CSV と、アプリへ戻せる JSON に書き出す。DB は読むだけで書き換えない。
// 使い方: npm run export:data -- [出力先フォルダ]（省略時は data/exports/YYYY-MM-DD）
import Database from "better-sqlite3";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dbFile = process.env.KAKEIBO_DB_FILE || fileURLToPath(new URL("../data/kakeibo.sqlite", import.meta.url));
const stamp = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
const outDir = resolve(process.argv[2] || fileURLToPath(new URL(`../data/exports/${stamp}`, import.meta.url)));

const db = new Database(dbFile, { readonly: true, fileMustExist: true });
const row = db.prepare("SELECT data, updated_at FROM app_state WHERE id = 1").get();
if (!row) throw new Error("DBに家計簿のデータがありません");
const state = JSON.parse(row.data);
const hasMemo = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memo_items'").get());
const memoSections = hasMemo ? db.prepare("SELECT * FROM memo_sections WHERE deleted = 0 ORDER BY pinned_rev = 0, pinned_order, activity_rev DESC").all() : [];
const memoItems = hasMemo ? db.prepare("SELECT * FROM memo_items WHERE deleted = 0 ORDER BY position, id").all() : [];
db.close();

const memberName = new Map(state.members.map((item) => [item.id, item.name]));
const categoryName = new Map(state.categories.map((item) => [item.id, item.name]));
const accountById = new Map(state.assetAccounts.map((item) => [item.id, item]));
const who = (id) => memberName.get(id) || id || "";
const cell = (value) => {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
// Excel で文字化けしないよう、先頭に BOM を付けた UTF-8 にする
const writeCsv = (name, header, rows) => {
  writeFileSync(join(outDir, name), `﻿${[header, ...rows].map((line) => line.map(cell).join(",")).join("\r\n")}\r\n`);
  return rows.length;
};
const byKey = (...keys) => (a, b) => {
  for (const key of keys) {
    const compared = String(a[key] ?? "").localeCompare(String(b[key] ?? ""));
    if (compared) return compared;
  }
  return 0;
};

mkdirSync(outDir, { recursive: true });
const counts = {};
counts["支出.csv"] = writeCsv("支出.csv",
  ["支払日", "対象年月", "支払った人", "カテゴリ", "内容", "金額（円）", "区分", "精算対象", "通貨", "外貨の金額", "レート（円）", "レートの種類", "メモ", "削除日時", "ID"],
  [...state.expenses].sort(byKey("paymentDate", "createdAt")).map((item) => [
    item.paymentDate, item.targetMonth, who(item.payerId), categoryName.get(item.categoryId) || "", item.description, item.amount,
    item.expenseType === "personal" ? "個人" : "共通", item.expenseType === "shared" && item.includeInSettlement !== false ? "はい" : "いいえ",
    item.currency || "JPY", item.currency && item.currency !== "JPY" ? item.foreignAmount : "",
    item.exchangeRate || "", item.currency && item.currency !== "JPY" ? (item.exchangeRate ? (item.rateEstimated ? "概算" : "確定") : "円換算待ち") : "",
    item.memo, item.deletedAt || "", item.id
  ]));
counts["給与.csv"] = writeCsv("給与.csv", ["対象年月", "受け取る人", "給与（手取り）", "賞与（手取り）"],
  [...state.salaries].sort(byKey("targetMonth", "memberId")).map((item) => [item.targetMonth, who(item.memberId), item.amount || 0, item.bonusAmount || 0]));
counts["その他の収入.csv"] = writeCsv("その他の収入.csv", ["対象年月", "受け取る人", "名前", "金額"],
  [...state.otherIncomes].sort(byKey("targetMonth")).map((item) => [item.targetMonth, who(item.memberId), item.name, item.amount]));
counts["資産口座.csv"] = writeCsv("資産口座.csv", ["持ち主", "名前", "種類", "現在の残高", "基準日", "メモ", "削除日時", "ID"],
  state.assetAccounts.map((item) => [who(item.memberId), item.name, item.type, item.balance, item.asOfDate, item.memo, item.deletedAt || "", item.id]));
counts["資産推移.csv"] = writeCsv("資産推移.csv",
  ["記録日", "記録日時", "持ち主", "口座", "その口座の残高", "記録時点の資産総額", "うち現金", "うち証券", "操作"],
  [...state.assetSnapshots].sort(byKey("recordedAt", "recordedDate")).map((item) => {
    const account = accountById.get(item.accountId);
    return [item.recordedDate, item.recordedAt, who(account?.memberId), account?.name || item.accountId, item.balance, item.totalBalance,
      item.typeBalances?.["現金"] ?? "", item.typeBalances?.["証券"] ?? "", item.action === "deleted" ? "削除" : "追加・更新"];
  }));
const memberIds = state.members.map((item) => item.id);
counts["月ごとの負担割合.csv"] = writeCsv("月ごとの負担割合.csv", ["年月", ...memberIds.map((id) => `${who(id)}の割合`), "メモ"],
  [...state.months].sort(byKey("key")).map((item) => [item.key, ...memberIds.map((id) => item.shares?.[id] ?? ""), item.memo]));
counts["固定費テンプレート.csv"] = writeCsv("固定費テンプレート.csv", ["名前", "金額", "毎月の支払日", "支払う人", "カテゴリ", "区分", "有効"],
  state.recurringExpenses.map((item) => [item.name, item.amount, item.dayOfMonth, who(item.payerId), categoryName.get(item.categoryId) || "",
    item.expenseType === "personal" ? "個人" : "共通", item.isActive === false ? "いいえ" : "はい"]));
counts["カテゴリ.csv"] = writeCsv("カテゴリ.csv", ["名前", "表示"], state.categories.map((item) => [item.name, item.isActive ? "表示" : "非表示"]));

const itemsBySection = new Map(memoSections.map((section) => [section.id, []]));
for (const item of memoItems) itemsBySection.get(item.section_id)?.push(item);
writeFileSync(join(outDir, "共有メモ.md"), `${memoSections.map((section) => `## ${section.title || "（見出しなし）"}\n\n${
  itemsBySection.get(section.id).map((item) => `${"  ".repeat(item.indent || 0)}- [${item.checked ? "x" : " "}] ${item.text}`).join("\n")}`).join("\n\n")}\n`);
counts["共有メモ.md"] = memoItems.length;

writeFileSync(join(outDir, "家計簿データ.json"), `${JSON.stringify({ exportedAt: new Date().toISOString(), ...state }, null, 2)}\n`);
writeFileSync(join(outDir, "はじめにお読みください.txt"), [
  `ふたり家計簿の入力データ（${stamp} 書き出し、DBの最終保存 ${row.updated_at}）`,
  "",
  "・CSV はExcelやNumbersでそのまま開けます。金額はすべて円です。",
  "・支出.csv には削除した支出も「削除日時」付きで入っています。集計するときは削除日時が空の行だけを使ってください。",
  "・資産推移.csv は、資産を追加・更新・削除するたびに残した記録です。「記録時点の資産総額」がホームの資産推移グラフの元の値です。",
  "・家計簿データ.json は、アプリの 設定 → 保存とバックアップ → 詳細 →「JSONファイルを読み込む」でそのまま戻せます（共有メモは含みません）。",
  "・共有メモ.md は共有メモの内容（チェック済みは [x]）です。",
  ""
].join("\n"));

console.log(`書き出しました: ${outDir}`);
for (const [name, count] of Object.entries(counts)) console.log(`  ${name}: ${count}件`);
