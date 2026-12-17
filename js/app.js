// @ts-check
import {
  calculateAssetTotals, calculateCashFlowSummary, calculateChartScale, calculateLineChart, calculateSalaryTotals,
  calculateMultiLineChart, calculateSettlement, calculateTrendSummary, duplicateOf, expenseMatchesCategory, monthCalendarDays, monthLabel,
  normalizeNumericInput, parseNumericInput, shiftMonth, today, uid, validateExpense, yen
} from "./domain.js";
import {
  activeExpenses, createManualBackup, createMonth, importState, listBackups, listChanges, loadState, restoreBackup, saveState, sendNewExpense
} from "./store.js";
import { createMemo } from "./memo.js";
import { askConfirm, isConfirmOpen } from "./confirm-dialog.js";

let state;
let storageInfo = {};
let lastSavedState;
let saving = false;
let backupBusy = false;
let backupList = [];
let backupBrowserOpen = false;
let restoreCandidate = null;
let view = "home";
let returnFromAddView = "expenses";
let editingId = null;
let filters = {};
let expenseSearchOpen = false;
let expenseSort = "date-desc";
let mobileExpenseSheetOpen = false;
let expenseCalendarMode = "input";
let selectedExpenseDate = null;
let expenseCalendarAwayAt = null;
let expenseSheetDirty = false;
let expenseSheetReturnElement = null;
let expenseSheetScrollTop = 0;
let expenseDraft = null;
let expenseContinueEntry = false;
let monthPickerOpen = false;
let otherIncomeModalOpen = false;
let editingOtherIncomeId = null;
let recurringModalOpen = false;
let editingRecurringId = null;
let assetModalOpen = false;
let editingAssetId = null;
let salarySaveTimer;
let lastSaveError = "";
let formDirty = false;
let pendingRemoteState = null;
let syncBusy = false;
let offlineMemoOnly = false;
let stateLoading = false;
let stateLoadFailed = false;
let memoWasShown = false;
let confirmOpen = false;
let historyTab = "months";
// この端末で動いているアプリの版（設定画面に出す。最新でなければ開き直すと入れ替わる）
let appVersion = { running: null, latest: null };
async function readAppVersion() {
  try {
    const meta = await caches.open("futari-kakeibo-meta");
    const saved = await meta.match("./current-shell");
    const running = saved ? (await saved.text()).replace("futari-kakeibo-shell-", "") : null;
    const latest = await fetch("./shell-version", { cache: "no-store" }).then((response) => response.json()).then((body) => body.version).catch(() => null);
    appVersion = { running, latest };
    if (view === "settings" && !localEditNeedsProtection()) render();
  } catch { /* 版が読めなくても使える */ }
}
function appVersionText() {
  const { running, latest } = appVersion;
  if (!running) return "このブラウザでは端末に保存していません（毎回サーバーから読み込みます）";
  const short = running.slice(0, 7);
  if (!latest) return `${short}`;
  return running === latest ? `${short}（最新）` : `${short}（新しい版 ${latest.slice(0, 7)} を受け取り中です。開き直すと入れ替わります）`;
}
let changeLog = { entries: [], hasMore: false, loading: false, error: "", loadedAt: 0 };
const readLocal = (key) => { try { return window.localStorage?.getItem(key) ?? null; } catch { return null; } };
const writeLocal = (key, value) => { try { window.localStorage?.setItem(key, value); } catch { /* storage is optional */ } };
const EXPENSE_OPTIONS_KEY = "futari-kakeibo:offline-expense-options";
const EXPENSE_OUTBOX_PREFIX = "futari-kakeibo:unsent-expense:";
const LAST_OFFLINE_PAYER_KEY = "futari-kakeibo:last-offline-payer";
let offlineExpenseOptions = (() => {
  try {
    const options = JSON.parse(readLocal(EXPENSE_OPTIONS_KEY));
    return Array.isArray(options?.members) && Array.isArray(options?.categories) && options.settings ? options : null;
  } catch { return null; }
})();
const expenseEntryState = () => state ?? offlineExpenseOptions;
const offlineExpenseAvailable = () => Boolean(window.isSecureContext && expenseEntryState());
let sendingExpenses = false;
const expenseSendErrors = new Map();

function cacheExpenseOptions() {
  if (!window.isSecureContext) return;
  const { lastPayerId, visibleExpenseCurrencies, lastExchangeRates } = state.settings;
  offlineExpenseOptions = { members: activeMembers(), categories: categoriesByUsage(), expenses: [],
    settings: { lastPayerId, visibleExpenseCurrencies, lastExchangeRates } };
  writeLocal(EXPENSE_OPTIONS_KEY, JSON.stringify(offlineExpenseOptions));
}

function unsentExpenses() {
  try {
    return Object.keys(window.localStorage).filter((key) => key.startsWith(EXPENSE_OUTBOX_PREFIX))
      .map((key) => {
        try {
          const item = JSON.parse(readLocal(key));
          return item?.id === key.slice(EXPENSE_OUTBOX_PREFIX.length) && typeof item.createdAt === "string" ? item : null;
        } catch { return null; }
      }).filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  } catch { return []; }
}

function expenseOutboxContent() {
  const expenses = unsentExpenses();
  if (!expenses.length) return "";
  return `<div class="notice warning"><strong>未送信の支出 ${expenses.length}件</strong><p>家計簿につながると自動で送信します。</p><ul>${expenses.map((item) => `<li>${esc(item.paymentDate)} ${esc(item.description || "支出")} ${esc(hasForeign(item) ? foreignAmountLabel(item.currency, item.foreignAmount) : yen(item.amount))}${expenseSendErrors.has(item.id) ? ` <span>（${esc(expenseSendErrors.get(item.id))}）</span>` : ""}</li>`).join("")}</ul></div>`;
}

function updateExpenseOutbox() {
  const outbox = document.querySelector("[data-expense-outbox]");
  if (outbox) outbox.innerHTML = expenseOutboxContent();
}

async function sendUnsentExpenses() {
  if (!window.isSecureContext || sendingExpenses || document.hidden || window.navigator?.onLine === false) return;
  const expenses = unsentExpenses();
  if (!expenses.length) return;
  sendingExpenses = true;
  let sent = 0;
  let backupFailed = false;
  try {
    for (const item of expenses) {
      try {
        const result = await sendNewExpense(item);
        window.localStorage.removeItem(`${EXPENSE_OUTBOX_PREFIX}${item.id}`);
        expenseSendErrors.delete(item.id);
        backupFailed ||= result.backupOk === false;
        sent++;
      } catch (error) {
        if (error.status !== 400 && error.status !== 409) break;
        expenseSendErrors.set(item.id, error.message);
      }
    }
  } finally {
    sendingExpenses = false;
    updateExpenseOutbox();
    if (sent) {
      toast(`${sent}件の支出を送信しました${backupFailed ? "（バックアップに失敗）" : ""}`);
      if (state) refreshSharedState(true);
      else loadSharedState();
    }
  }
}

const DISPLAYED_MONTH_KEY = "futari-kakeibo:displayed-month";
const EXPENSE_CALENDAR_RESET_AFTER_MS = 30 * 60 * 1000;
const monthKeyPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
const storedMonth = readLocal(DISPLAYED_MONTH_KEY);
let localMonth = monthKeyPattern.test(storedMonth ?? "") ? storedMonth : null;
const displayedMonth = () => localMonth ?? state.selectedMonth;

function selectDisplayedMonth(key) {
  if (!monthKeyPattern.test(key) || localMonth === key) return;
  localMonth = key;
  writeLocal(DISPLAYED_MONTH_KEY, key);
}

async function loadChanges(more = false) {
  if (changeLog.loading || typeof listChanges !== "function") return;
  changeLog.loading = true;
  try {
    const before = more ? changeLog.entries.at(-1)?.id : null;
    const result = await listChanges(before);
    changeLog = { entries: more ? [...changeLog.entries, ...result.entries] : result.entries, hasMore: result.hasMore, loading: false, error: "", loadedAt: Date.now() };
  } catch (error) {
    changeLog = { ...changeLog, loading: false, error: error.message, loadedAt: Date.now() };
  }
  if (view === "history" && historyTab === "changes" && !localEditNeedsProtection()) render();
}

// 外貨での支出：円の金額（集計・精算に使う）と、元の通貨・金額・レートを一緒に残す
const CURRENCIES = [
  ["JPY", "円（外貨なし）"], ["USD", "米ドル"], ["EUR", "ユーロ"], ["GBP", "英ポンド"], ["KRW", "韓国ウォン"], ["TWD", "台湾ドル"],
  ["CNY", "人民元"], ["HKD", "香港ドル"], ["THB", "タイバーツ"], ["SGD", "シンガポールドル"], ["AUD", "豪ドル"], ["CAD", "カナダドル"],
  ["NZD", "NZドル"], ["CHF", "スイスフラン"], ["PHP", "フィリピンペソ"], ["VND", "ベトナムドン"], ["IDR", "インドネシアルピア"], ["MYR", "マレーシアリンギット"]
];
const NO_DECIMAL_CURRENCIES = new Set(["KRW", "VND", "IDR"]);
const foreignAmountLabel = (currency, amount) => `${currency} ${Number(amount).toLocaleString("en-US", NO_DECIMAL_CURRENCIES.has(currency) ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const hasForeign = (item) => Boolean(item?.currency && item.currency !== "JPY" && Number.isFinite(Number(item.foreignAmount)));
const foreignNote = (item) => hasForeign(item) ? `<small class="foreign-note">${esc(foreignAmountLabel(item.currency, item.foreignAmount))}${item.rateEstimated && item.exchangeRate ? "・概算" : ""}</small>` : "";

const CURRENCY_SYMBOLS = {
  JPY: "¥", USD: "$", EUR: "€", GBP: "£", KRW: "₩", TWD: "NT$", CNY: "元", HKD: "HK$", THB: "฿", SGD: "S$",
  AUD: "A$", CAD: "C$", NZD: "NZ$", CHF: "CHF", PHP: "₱", VND: "₫", IDR: "Rp", MYR: "RM"
};
const LAST_CURRENCY_KEY = "futari-kakeibo:last-currency";
const isCurrency = (code) => CURRENCIES.some(([value]) => value === code);
// 円換算待ち：外貨の金額だけ入れて、レートがまだない支出（円の集計には0円として入る）
// 概算レートのものも、レートを入れて確定するまでは「円換算待ち」として注意を出す（円の目安は表示・集計する）
const isPendingConversion = (item) => hasForeign(item) && (!item.exchangeRate || Boolean(item.rateEstimated));
const expenseAmountText = (item) => hasForeign(item) && !item.exchangeRate ? "円換算待ち" : yen(item.amount);
// 新しい支出は、この端末で最後に使った通貨で始める（旅行中は外貨のまま続けて入力できる）
const currencyIsShown = (code) => {
  const selected = expenseEntryState()?.settings.visibleExpenseCurrencies;
  return code === "JPY" || !Array.isArray(selected) || selected.includes(code);
};
const preferredCurrency = () => {
  const saved = readLocal(LAST_CURRENCY_KEY);
  return isCurrency(saved) && currencyIsShown(saved) ? saved : "JPY";
};
const rememberedRate = (currency) => Number(expenseEntryState()?.settings.lastExchangeRates?.[currency]) || null;
// 概算レート（サーバーが公開のレートサービスから1日数回取得。端末にも保存して電波がないときに使う）
const RATES_KEY = "futari-kakeibo:rates";
let liveRates = (() => { try { return JSON.parse(readLocal(RATES_KEY) || "null")?.rates || null; } catch { return null; } })();
const estimatedRate = (currency) => Number(liveRates?.[currency]) || rememberedRate(currency) || null;
let pendingAutoConverted = false;
async function loadRates() {
  try {
    const body = await fetch("./api/rates", { cache: "no-cache" }).then((response) => response.json());
    if (!body?.rates) return;
    liveRates = body.rates;
    writeLocal(RATES_KEY, JSON.stringify({ rates: body.rates, updatedAt: body.updatedAt }));
    convertPendingWithEstimate();
  } catch { /* 保存済みの概算レートを使う */ }
}
// レートなしで保存した外貨の支出は、概算レートで円にしておく（あとで明細の金額に直せる）
function convertPendingWithEstimate() {
  // 入力中の画面を描き直さないよう、入力していないときだけ行う（次に開いたときにまた試す）
  if (pendingAutoConverted || !state || saving || !liveRates || localEditNeedsProtection()) return;
  const targets = state.expenses.filter((item) => !item.deletedAt && hasForeign(item) && !item.exchangeRate
    && Number(liveRates[item.currency]) > 0
    && Number.isSafeInteger(Math.round(Number(item.foreignAmount) * Number(liveRates[item.currency]))));
  if (!targets.length) return;
  pendingAutoConverted = true;
  const now = new Date().toISOString();
  for (const item of targets) {
    item.exchangeRate = Number(liveRates[item.currency]);
    item.amount = Math.round(Number(item.foreignAmount) * item.exchangeRate);
    item.rateEstimated = true;
    item.updatedAt = now;
  }
  commit(`外貨の支出${targets.length}件を概算レートで円にしました`);
}

function currencyControl(item) {
  const currency = item.currency || "JPY";
  return `<button type="button" class="currency-button" data-currency-toggle aria-haspopup="listbox" aria-expanded="false" aria-label="通貨を選ぶ（今：${esc(currency === "JPY" ? "円" : currency)}）">${esc(CURRENCY_SYMBOLS[currency])}</button>
    <input type="hidden" name="currency" value="${esc(currency)}">
    <div class="currency-picker" role="listbox" aria-label="通貨" hidden>${CURRENCIES.filter(([code]) => currencyIsShown(code) || code === currency).map(([code, name]) => `<button type="button" role="option" data-pick-currency="${code}" aria-selected="${code === currency}"><b>${esc(CURRENCY_SYMBOLS[code])}</b><span>${code === "JPY" ? "円" : `${code} ${name}`}</span></button>`).join("")}</div>`;
}

// 外貨のときだけ出す行：レートと円の金額はどちらも任意。空なら「円換算待ち」で保存する
function foreignLine(item) {
  const currency = item.currency || "JPY";
  const rate = item.exchangeRate || (currency !== "JPY" ? estimatedRate(currency) : null);
  const estimated = !item.exchangeRate || Boolean(item.rateEstimated);
  const yenValue = hasForeign(item) && item.exchangeRate ? item.amount : "";
  return `<div class="foreign-line" data-foreign-line ${currency === "JPY" ? "hidden" : ""}>
    <label>レート<input name="exchangeRate" type="text" inputmode="decimal" autocomplete="off" data-foreign-field="rate" data-estimated="${estimated ? "1" : "0"}" value="${esc(rate ?? "")}" placeholder="任意"><span>円/<span data-currency-code>${esc(currency)}</span></span></label>
    <label>円では<input name="yenAmount" type="text" inputmode="numeric" autocomplete="off" data-foreign-field="yen" value="${esc(yenValue)}" placeholder="任意"><span>円</span></label>
    <p class="foreign-result" data-foreign-result></p>
  </div>`;
}

function updateForeignLine(form, changed = null) {
  if (!form) return;
  const currency = form.querySelector("[name=currency]")?.value || "JPY";
  const result = form.querySelector("[data-foreign-result]");
  const rateField = /** @type {HTMLInputElement | null} */ (form.querySelector("[name=exchangeRate]"));
  const yenField = /** @type {HTMLInputElement | null} */ (form.querySelector("[name=yenAmount]"));
  if (currency === "JPY" || !rateField || !yenField) return;
  const foreignValue = parseNumericInput(/** @type {HTMLInputElement} */ (form.querySelector("[name=amount]")).value);
  const rate = parseNumericInput(rateField.value);
  const yenValue = parseNumericInput(yenField.value);
  // 自分でレートや円を入れたら「概算」ではなくなる
  if (changed?.dataset?.foreignField === "rate" || changed?.dataset?.foreignField === "yen") rateField.dataset.estimated = "0";
  if (changed?.dataset?.foreignField === "yen" && Number.isFinite(yenValue) && Number.isFinite(foreignValue) && foreignValue !== 0) {
    rateField.value = String(Math.round(yenValue / foreignValue * 10000) / 10000);
  } else if (changed?.dataset?.foreignField !== "yen" && Number.isFinite(rate) && rate > 0 && Number.isFinite(foreignValue)) {
    yenField.value = foreignValue ? String(Math.round(foreignValue * rate)) : "";
  }
  if (!result) return;
  const finalRate = parseNumericInput(rateField.value);
  result.textContent = Number.isFinite(foreignValue) && foreignValue !== 0 && Number.isFinite(finalRate) && finalRate > 0
    ? `${foreignAmountLabel(currency, foreignValue)} ≈ ${yen(Math.round(foreignValue * finalRate))}${rateField.dataset.estimated === "1" ? "（概算レート。明細の金額が分かれば直せます）" : ""}`
    : "レートが空なら「円換算待ち」で保存し、あとでまとめて円にできます";
}

function setFormCurrency(form, currency) {
  if (!form || !isCurrency(currency)) return;
  /** @type {HTMLInputElement} */ (form.querySelector("[name=currency]")).value = currency;
  const button = form.querySelector("[data-currency-toggle]");
  if (button) {
    button.textContent = CURRENCY_SYMBOLS[currency];
    button.setAttribute("aria-label", `通貨を選ぶ（今：${currency === "JPY" ? "円" : currency}）`);
    button.setAttribute("aria-expanded", "false");
  }
  form.querySelector(".currency-picker")?.setAttribute("hidden", "");
  for (const option of form.querySelectorAll("[data-pick-currency]")) option.setAttribute("aria-selected", String(option.dataset.pickCurrency === currency));
  const line = form.querySelector("[data-foreign-line]");
  if (line) line.hidden = currency === "JPY";
  form.querySelectorAll("[data-currency-code]").forEach((node) => { node.textContent = currency; });
  const rateField = /** @type {HTMLInputElement | null} */ (form.querySelector("[name=exchangeRate]"));
  if (rateField) {
    rateField.value = currency === "JPY" ? "" : String(estimatedRate(currency) ?? "");
    rateField.dataset.estimated = "1";
  }
  const yenField = /** @type {HTMLInputElement | null} */ (form.querySelector("[name=yenAmount]"));
  if (yenField) yenField.value = "";
  // 外貨は小数（例：25.40）を使うので、円の四捨五入を外す
  const amountField = /** @type {HTMLInputElement | null} */ (form.querySelector("[name=amount]"));
  if (amountField?.id === "sheet-amount") amountField.toggleAttribute("data-money-rounded", currency === "JPY");
  const hint = form.querySelector("[data-amount-hint]");
  if (hint) hint.textContent = currency === "JPY" ? hint.dataset.amountHint : "外貨は小数（例：12.50）も入力できます";
  writeLocal(LAST_CURRENCY_KEY, currency);
  updateForeignLine(form);
  amountField?.focus?.();
}

// 円換算待ちの外貨支出を、通貨ごとに1つのレートでまとめて円にする
function pendingConversionNotice(placement) {
  const groups = new Map();
  for (const item of state.expenses) {
    if (item.deletedAt || !isPendingConversion(item)) continue;
    if (!groups.has(item.currency)) groups.set(item.currency, []);
    groups.get(item.currency).push(item);
  }
  if (!groups.size) return "";
  // 目立たせすぎない一行の注意。レートを入れると、その通貨の換算待ちをまとめて円にする
  return `<div class="pending-note is-${placement}" role="note">${[...groups].map(([currency, items]) => `<p>※ 円換算待ち ${esc(currency)} ${items.length}件<span class="pending-total">（${esc(foreignAmountLabel(currency, items.reduce((sum, item) => sum + Number(item.foreignAmount), 0)))}）</span><span class="pending-inline"><input type="text" inputmode="decimal" autocomplete="off" aria-label="${esc(currency)}のレート（1${esc(currency)}は何円）" value="${estimatedRate(currency) ?? ""}" placeholder="レート"><button type="button" class="link" data-convert-currency="${esc(currency)}">円にする</button></span></p>`).join("")}</div>`;
}

async function convertPending(currency, rateText) {
  if (!state || saving || backupBusy) return toast("保存中です");
  const rate = parseNumericInput(rateText);
  if (!Number.isFinite(rate) || rate <= 0) return toast("レートを数字で入れてください");
  const targets = state.expenses.filter((item) => !item.deletedAt && item.currency === currency && isPendingConversion(item));
  if (!targets.length) return;
  if (targets.some((item) => !Number.isSafeInteger(Math.round(Number(item.foreignAmount) * rate)))) {
    return toast("円換算後の金額が入力できる範囲を超えています");
  }
  const now = new Date().toISOString();
  for (const item of targets) {
    item.exchangeRate = rate;
    item.amount = Math.round(Number(item.foreignAmount) * rate);
    item.rateEstimated = false;
    item.updatedAt = now;
  }
  state.settings.lastExchangeRates = { ...(state.settings.lastExchangeRates || {}), [currency]: rate };
  return commit(`${currency} ${targets.length}件を円にしました`);
}

const CHANGE_VERBS = { add: "追加", update: "変更", delete: "削除", restore: "元に戻しました" };
function changeSentence(entry) {
  if (entry.area === "バックアップ") return "バックアップから復元";
  if (entry.area === "まとめて変更") return "まとめて変更";
  return entry.action === "restore" ? `${entry.area}を元に戻しました` : `${entry.area}を${CHANGE_VERBS[entry.action] || "変更"}`;
}

function changesView() {
  if (Date.now() - changeLog.loadedAt > 5000 && !changeLog.loading) setTimeout(() => loadChanges(), 0);
  const groups = new Map();
  for (const entry of changeLog.entries) {
    const at = new Date(entry.at);
    const key = at.toLocaleDateString("ja-JP", { year: "numeric", month: "long", day: "numeric", weekday: "short" });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const body = !changeLog.entries.length
    ? `<div class="empty-state card"><h2>${changeLog.loading || !changeLog.loadedAt ? "読み込んでいます" : changeLog.error ? "変更履歴を読めませんでした" : "変更はまだ記録されていません"}</h2>${changeLog.error ? `<p>${esc(changeLog.error)}</p>` : ""}</div>`
    : [...groups].map(([day, entries]) => `<section class="change-day"><h2>${esc(day)}</h2><ul class="card change-list">${entries.map((entry) => `<li class="change-row is-${esc(entry.action)}">
        <time datetime="${esc(entry.at)}">${new Date(entry.at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}</time>
        <div><strong>${esc(changeSentence(entry))}</strong><span class="change-label">${esc(entry.label)}</span>${entry.changes.map((change) => `<span class="change-diff">${esc(change.field)}：<s>${esc(change.before)}</s> → ${esc(change.after)}</span>`).join("")}</div>
      </li>`).join("")}</ul></section>`).join("");
  return `${body}${changeLog.hasMore ? `<button type="button" class="secondary wide" data-load-more-changes ${changeLog.loading ? "disabled" : ""}>もっと見る</button>` : ""}`;
}
let stateSlow = false;
const NAV_VIEWS = ["home", "memo", "expenses", "salary", "assets", "history", "settings"];
const LAST_VIEW_KEY = "futari-kakeibo:last-view";
// 前回見ていた画面で開く（メモを見ていたら、開いてすぐメモが出る）
const readLastView = () => {
  const saved = readLocal(LAST_VIEW_KEY);
  return NAV_VIEWS.includes(saved) ? saved : null;
};
const saveLastView = (target) => {
  if (NAV_VIEWS.includes(target)) writeLocal(LAST_VIEW_KEY, target);
};

/**
 * アプリと同じ見た目の確認画面で確認する（確認中は同期で画面を描き直さない）。
 * 確認画面を使えない環境では標準の確認にする。
 */
async function ask(title, { description = "", okLabel = "OK", danger = false } = {}) {
  if (typeof askConfirm !== "function" || typeof document.createElement !== "function") return confirm(description ? `${title}\n${description}` : title);
  confirmOpen = true;
  try { return await askConfirm({ title, description, okLabel, danger }); }
  finally { confirmOpen = typeof isConfirmOpen === "function" && isConfirmOpen(); }
}
const DISCARD = { description: "保存していない入力は失われます。", okLabel: "破棄して移動", danger: true };
const SYNC_INTERVAL_MS = 2000;
const TREND_PERIODS = [6, 12, 24, 0];
const TREND_PERIOD_STORAGE_KEY = "futari-kakeibo:home-trend-period";
let memo = null;
function sharedMemo() {
  if (!memo && typeof createMemo === "function") memo = createMemo({ toast: (message) => toast(message) });
  return memo;
}
const defaultTrendPeriod = () => window.matchMedia?.("(max-width: 520px)")?.matches ? 6 : 12;
const readTrendPeriod = () => {
  try {
    const raw = window.localStorage?.getItem(TREND_PERIOD_STORAGE_KEY);
    const value = raw === null ? NaN : Number(raw);
    return TREND_PERIODS.includes(value) ? value : defaultTrendPeriod();
  } catch { return defaultTrendPeriod(); }
};
const writeTrendPeriod = (value) => {
  try { window.localStorage?.setItem(TREND_PERIOD_STORAGE_KEY, String(value)); } catch { /* storage is optional */ }
};
let trendPeriod = readTrendPeriod();
const root = document.querySelector("#app");
const toastElement = document.querySelector("#toast");
const cloneState = (value) => JSON.parse(JSON.stringify(value));
const dateTimeLabel = (value) => value ? new Date(value).toLocaleString("ja-JP") : "まだありません";
const numberLabel = (value) => `${new Intl.NumberFormat("ja-JP").format(value)}円`;
const inputAmountLabel = (value) => value ? new Intl.NumberFormat("ja-JP").format(value) : "";
const salaryMoney = (value) => `¥${new Intl.NumberFormat("ja-JP").format(value || 0)}`;
const manYenLabel = (value) => `${new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 }).format(value / 10000)}万円`;
const signedYenLabel = (value) => `${value > 0 ? "+" : value < 0 ? "-" : ""}${yen(Math.abs(value))}`;
const percentageLabel = (value) => value === null ? "—" : `${value.toFixed(1)}%`;
const recordDateLabel = (value) => value ? value.replaceAll("-", "/") : "記録日なし";
const backupOperationLabel = (operation) => ({ "expense-created": "支出追加", "asset-created": "資産追加", manual: "手動作成", "pre-restore": "復元前" }[operation] || "旧形式");
const weekdayLabels = ["日", "月", "火", "水", "木", "金", "土"];

const esc = (value = "") => String(value).replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const groupedMoneyLabel = (value) => value === "" || value === null || value === undefined || !Number.isFinite(Number(value))
  ? "" : Number(value).toLocaleString("ja-JP");
const DEFAULT_SHORTCUT_NAMES = ["食費", "外食", "日用品", "交通費", "娯楽", "旅行", "医療費", "その他"];
function shortcutCategories(source = state) {
  const counts = new Map();
  source.expenses.filter((item) => !item.deletedAt).forEach((item) => {
    counts.set(item.categoryId, (counts.get(item.categoryId) || 0) + 1);
  });
  return [...source.categories]
    .filter((item) => item.isActive)
    .sort((a, b) => {
      const countDiff = (counts.get(b.id) || 0) - (counts.get(a.id) || 0);
      if (countDiff) return countDiff;
      const rankA = DEFAULT_SHORTCUT_NAMES.indexOf(a.name);
      const rankB = DEFAULT_SHORTCUT_NAMES.indexOf(b.name);
      if (rankA !== rankB) return (rankA < 0 ? 99 : rankA) - (rankB < 0 ? 99 : rankB);
      return (a.displayOrder || 0) - (b.displayOrder || 0);
    })
    .slice(0, 6);
}
const member = (id) => state.members.find((item) => item.id === id);
const category = (id) => state.categories.find((item) => item.id === id);
function categoriesByUsage(source = state) {
  const counts = new Map();
  source.expenses.filter((item) => !item.deletedAt).forEach((item) => {
    counts.set(item.categoryId, (counts.get(item.categoryId) || 0) + 1);
  });
  return [...source.categories].sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0));
}
const currentMonth = () => state.months.find((item) => item.key === displayedMonth());
const expenses = () => activeExpenses(state, displayedMonth());
const activeMembers = (source = state) => source.members.filter((item) => item.isActive).sort((a, b) => a.displayOrder - b.displayOrder);
const currentShares = () => currentMonth()?.shares || Object.fromEntries(activeMembers().map((item) => [item.id, item.share]));
const calculation = () => calculateSettlement(expenses(), activeMembers(), currentShares(), state.settings.rounding);

function chartGridlines(scale, unit = "yen", includeZero = false) {
  const label = unit === "man" ? manYenLabel : numberLabel;
  const lines = includeZero ? [0, ...scale.lines] : scale.lines;
  const min = Number.isFinite(scale.min) ? scale.min : 0;
  const range = scale.max - min;
  return `<div class="utility-y-axis" aria-hidden="true">${lines.map((amount) =>
    `<span style="bottom:${(amount - min) / range * 100}%"><b>${label(amount)}</b><i></i></span>`
  ).join("")}</div>`;
}

function trendPeriodSwitch() {
  return `<div class="trend-period-control"><span>グラフ表示期間</span><div class="trend-period" role="group" aria-label="グラフ表示期間">${TREND_PERIODS.map((months) =>
    `<button type="button" data-trend-period="${months}" aria-pressed="${trendPeriod === months}">${months ? `${months}か月` : "全期間"}</button>`
  ).join("")}</div></div>`;
}

function categoryTrendCard(title, records, series, currentKey, firstKey, comparisonIndex = null) {
  const visibleRecords = records.slice(-trendPeriod).filter((item) => trendPeriod || item.key >= firstKey);
  const summary = calculateTrendSummary(records.slice(-12));
  const scale = calculateChartScale(Math.max(...visibleRecords.map((item) => item.amount), 1));
  const comparison = comparisonIndex === null ? summary : calculateTrendSummary(records.slice(-2).map((item) => ({ amount: item.segments[comparisonIndex] })));
  const comparisonLabel = comparisonIndex === null ? "前月比" : `${series[comparisonIndex].label}前月比`;
  const change = signedYenLabel(comparison.change);
  const chartLabelStep = trendPeriod ? (trendPeriod > 12 ? 2 : 1) : Math.max(1, Math.ceil(visibleRecords.length / 12));
  return `<article class="card utility-trend-card category-trend-card">
    <div class="trend-card-head">
      <div><h2>${title}の推移</h2><span class="trend-scope">${monthLabel(currentKey)}・入力済み分</span></div>
    </div>
    <div class="trend-summary">
      <div><span>対象月</span><strong>${yen(summary.current)}</strong></div>
      <div><span>${comparisonLabel}</span><strong class="${comparison.change > 0 ? "increase" : comparison.change < 0 ? "decrease" : ""}">${change}</strong></div>
      <div><span>直近12か月平均</span><strong>${yen(summary.average)}</strong></div>
    </div>
    <div class="chart-legend category-legend">${series.map((item) => `<span class="${item.barClass}">${esc(item.label)}</span>`).join("")}</div>
    <div class="trend-chart utility-chart category-trend period-${trendPeriod}">${chartGridlines(scale, "yen", true)}${visibleRecords.map((item, index) => {
      const chartMonth = Number(item.key.slice(5));
      const chartYear = Number(item.key.slice(0, 4));
      const yearBoundary = index > 0 && chartMonth === 1;
      const tooltip = `${monthLabel(item.key)}\n合計　${yen(item.amount)}\n${series.map((segment, segmentIndex) => `${segment.label}　${yen(item.segments[segmentIndex])}`).join("\n")}`;
      const height = (item.amount - scale.min) / (scale.max - scale.min) * 100;
      const showChartMonth = index % chartLabelStep === 0;
      return `<div class="trend-month ${yearBoundary ? "year-boundary" : ""} ${item.key === currentKey ? "is-current" : ""}" data-chart-tooltip="${esc(tooltip)}" aria-label="${esc(tooltip)}" tabindex="0"><div class="trend-bars">${item.amount > scale.min ? `<i class="category-stack" style="height:${height}%">${series.map((segment, segmentIndex) => `<span class="${segment.barClass}" style="height:${item.segments[segmentIndex] / item.amount * 100}%"></span>`).join("")}</i>` : ""}</div><small>${showChartMonth ? chartMonth : ""}${showChartMonth && trendPeriod ? "月" : ""}</small><em>${yearBoundary ? chartYear : "&nbsp;"}</em></div>`;
    }).join("")}</div>
  </article>`;
}

function localEditNeedsProtection() {
  return confirmOpen || Boolean(memo?.isEditing()) || saving || backupBusy || Boolean(salarySaveTimer) || mobileExpenseSheetOpen || assetModalOpen || otherIncomeModalOpen || recurringModalOpen || monthPickerOpen || formDirty || (["add", "offline-expense"].includes(view) && Boolean(document.querySelector("#expense-form")));
}

function applyRemoteState(loaded) {
  const scrollTop = window.scrollY || 0;
  state = loaded.state;
  storageInfo = loaded.storage;
  lastSavedState = cloneState(state);
  cacheExpenseOptions();
  pendingRemoteState = null;
  formDirty = false;
  render();
  window.scrollTo?.({ top: scrollTop, left: 0, behavior: "auto" });
  setTimeout(convertPendingWithEstimate, 0);
}

function flushPendingRemoteState() {
  if (pendingRemoteState && !localEditNeedsProtection()) applyRemoteState(pendingRemoteState);
}

async function refreshSharedState(force = false) {
  if (!state || syncBusy || saving || backupBusy || (!force && document.hidden)) return;
  syncBusy = true;
  const requestedAt = storageInfo.updatedAt;
  try {
    const loaded = await loadState();
    if (saving || backupBusy || requestedAt !== storageInfo.updatedAt) return;
    if (!loaded.storage?.updatedAt || loaded.storage.updatedAt === storageInfo.updatedAt) return;
    if (localEditNeedsProtection()) {
      pendingRemoteState = loaded;
      return;
    }
    applyRemoteState(loaded);
  } catch {
    // Keep the current state; the next poll or focus/online event retries.
  } finally {
    syncBusy = false;
  }
}

async function commit(message = "", operation = null, shouldRender = true) {
  if (saving) { toast("保存中です"); return false; }
  lastSaveError = "";
  saving = true;
  try {
    const expectedUpdatedAt = storageInfo.updatedAt || null;
    const baseState = expectedUpdatedAt ? cloneState(lastSavedState) : null;
    const result = await saveState(state, operation, expectedUpdatedAt, baseState);
    if (result.state) state = result.state;
    storageInfo = result.storage;
    lastSavedState = cloneState(state);
    cacheExpenseOptions();
    pendingRemoteState = null;
    formDirty = false;
    if (shouldRender) render();
    if (message) toast(result.backup?.ok === false && operation ? `${message}（バックアップは失敗）` : message);
    return true;
  } catch (error) {
    if (error.status === 409 && error.body?.state) {
      pendingRemoteState = { state: error.body.state, storage: error.body.storage };
    }
    state = cloneState(lastSavedState);
    lastSaveError = error.message;
    toast(`保存できませんでした：${error.message}`);
    return false;
  } finally {
    saving = false;
    sendUnsentExpenses();
  }
}

function toast(message) {
  toastElement.textContent = message;
  toastElement.classList.add("show");
  setTimeout(() => toastElement.classList.remove("show"), 2600);
}

async function refreshBackups() {
  const result = await listBackups();
  backupList = result.backups || [];
  const { updatedAt: _updatedAt, ...backupInfo } = result.storage || {};
  storageInfo = { ...storageInfo, ...backupInfo };
}

function settlementText(result = calculation()) {
  if (!result.amount) return "精算は不要です";
  return `${member(result.fromMemberId)?.shortName} から ${member(result.toMemberId)?.shortName} へ ${yen(result.amount)}`;
}

function overallSummary() {
  const members = activeMembers();
  const a = members.find((item) => item.id === "member_a") || members[0];
  const b = members.find((item) => item.id === "member_b") || members[1];
  const keys = [...new Set([
    ...state.months.map((month) => month.key),
    ...state.salaries.map((salary) => salary.targetMonth),
    ...state.otherIncomes.map((income) => income.targetMonth)
  ])].sort();
  const records = keys.map((key) => {
    const month = state.months.find((item) => item.key === key);
    const monthExpenses = activeExpenses(state, key);
    const shares = month?.shares || Object.fromEntries(members.map((item) => [item.id, item.share]));
    const result = calculateSettlement(monthExpenses, members, shares, state.settings.rounding);
    const salaryTotals = calculateSalaryTotals(state.salaries, members, key);
    const otherIncome = state.otherIncomes
      .filter((item) => item.targetMonth === key)
      .reduce((sum, item) => sum + item.amount, 0);
    const expenseTotal = monthExpenses.reduce((sum, item) => sum + item.amount, 0);
    let aToB = 0;
    if (result.fromMemberId === a.id && result.toMemberId === b.id) aToB = result.amount;
    if (result.fromMemberId === b.id && result.toMemberId === a.id) aToB = -result.amount;
    return {
      key,
      salary: salaryTotals.total + otherIncome,
      expense: expenseTotal,
      aToB
    };
  });
  const net = records.reduce((sum, item) => sum + item.aToB, 0);
  return {
    records,
    amount: Math.abs(net),
    from: net >= 0 ? a : b,
    to: net >= 0 ? b : a
  };
}

function assetTrendRecords() {
  const accounts = state.assetAccounts;
  const accountMap = new Map(accounts.map((account) => [account.id, account]));
  const owners = activeMembers().slice(0, 2);
  const snapshotDate = (snapshot) => snapshot.recordedDate || String(snapshot.recordedAt || "").slice(0, 10);
  const snapshots = [...state.assetSnapshots]
    .filter((snapshot) => snapshotDate(snapshot))
    .sort((a, b) =>
      snapshotDate(a).localeCompare(snapshotDate(b))
      || String(a.recordedAt || "").localeCompare(String(b.recordedAt || ""))
    );
  const latestByDate = new Map();
  snapshots.forEach((snapshot) => {
    latestByDate.set(snapshotDate(snapshot), snapshot);
  });
  let cursor = 0;
  const balances = new Map();
  return [...latestByDate.entries()].map(([date, snapshot], index) => {
    while (cursor < snapshots.length && snapshotDate(snapshots[cursor]) <= date) {
      const item = snapshots[cursor++];
      if (item.accountId) balances.set(item.accountId, item.action === "deleted" ? 0 : Number(item.balance || 0));
    }
    const reconstructedByType = {};
    const segments = owners.flatMap((owner) => ["現金", "証券"].map((type) => ({
      memberId: owner.id, type, amount: 0
    })));
    let reconstructedTotal = 0;
    for (const [accountId, balance] of balances) {
      reconstructedTotal += balance;
      const account = accountMap.get(accountId);
      if (!account) continue;
      reconstructedByType[account.type] = (reconstructedByType[account.type] || 0) + balance;
      const segment = segments.find((item) => item.memberId === account.memberId && item.type === account.type);
      if (segment) segment.amount += balance;
    }
    const useReconstructed = Boolean(snapshot.accountId) && balances.size > 0;
    const byType = useReconstructed ? reconstructedByType : (snapshot.typeBalances || reconstructedByType);
    let total = useReconstructed ? reconstructedTotal : Number(snapshot.totalBalance);
    if (!Number.isFinite(total)) total = Object.values(byType).reduce((sum, amount) => sum + Number(amount), 0);
    const cash = ["普通預金", "定期預金", "現金", "ポイント", "その他"]
      .reduce((sum, type) => sum + Number(byType[type] || 0), 0);
    const securities = Number(byType["証券"] || 0);
    return {
      id: snapshot.id || `snapshot_${index}`,
      date,
      recordedAt: snapshot.recordedAt,
      total,
      cash,
      securities,
      segments,
      other: Math.max(0, total - segments.reduce((sum, segment) => sum + segment.amount, 0))
    };
  });
}

/**
 * 資産をまだ登録していない頃の記録（0円）から線が立ち上がらないよう、先頭を削る。
 * ふたりとも残高が入った日から描く。片方しか登録していなければ、合計が入った日から描く。
 */
function trimAssetTrendStart(records, owners, ownerAmount) {
  const bothStart = records.findIndex((record) => owners.every((owner) => ownerAmount(record, owner) > 0));
  const start = bothStart >= 0 ? bothStart : records.findIndex((record) => Number(record.total) > 0);
  return start > 0 ? records.slice(start) : records;
}

function previousAssetRecord(records) {
  const latest = records.at(-1);
  if (!latest) return null;
  const target = new Date(`${latest.date.slice(0, 7)}-01`);
  target.setUTCDate(0);
  target.setUTCDate(Math.min(Number(latest.date.slice(8)), target.getUTCDate()));
  // 日付順に調べるので、同じ距離なら先に見つけた古い記録を使う。
  let closest = null;
  let closestDistance = Infinity;
  for (const record of records.slice(0, -1)) {
    const distance = Math.abs(Date.parse(record.date) - target.getTime());
    if (distance < closestDistance) {
      closest = record;
      closestDistance = distance;
    }
  }
  return closest;
}

function nav() {
  // Iconoir (MIT): https://iconoir.com — license: licenses/iconoir.txt
  const items = [
    ["home", `<svg width="24" height="24" viewBox="0 0 24 24" stroke-width="1.5" fill="none" xmlns="http://www.w3.org/2000/svg"> <path d="M2 8L11.7317 3.13416C11.9006 3.04971 12.0994 3.0497 12.2683 3.13416L22 8" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M20 11V19C20 20.1046 19.1046 21 18 21H6C4.89543 21 4 20.1046 4 19V11" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> </svg>`, "ホーム"],
    ["memo", `<svg width="24" height="24" viewBox="0 0 24 24" stroke-width="1.5" fill="none" xmlns="http://www.w3.org/2000/svg"> <path d="M14.3632 5.65156L15.8431 4.17157C16.6242 3.39052 17.8905 3.39052 18.6716 4.17157L20.0858 5.58579C20.8668 6.36683 20.8668 7.63316 20.0858 8.41421L18.6058 9.8942M14.3632 5.65156L4.74749 15.2672C4.41542 15.5993 4.21079 16.0376 4.16947 16.5054L3.92738 19.2459C3.87261 19.8659 4.39148 20.3848 5.0115 20.33L7.75191 20.0879C8.21972 20.0466 8.65806 19.8419 8.99013 19.5099L18.6058 9.8942M14.3632 5.65156L18.6058 9.8942" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> </svg>`, "メモ"],
    ["expenses", `<svg width="24" height="24" viewBox="0 0 24 24" stroke-width="1.5" fill="none" xmlns="http://www.w3.org/2000/svg"> <path d="M22 9V17C22 18.1046 21.1046 19 20 19H4C2.89543 19 2 18.1046 2 17V7C2 5.89543 2.89543 5 4 5H20C21.1046 5 22 5.89543 22 7V9ZM22 9H6" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> </svg>`, "支出管理"],
    ["salary", `<svg width="24" height="24" stroke-width="1.5" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"> <path d="M6 12H18" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M6 4L12 12M18 4L12 12M12 12V20" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M6 16H18" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> </svg>`, "給与"],
    ["assets", `<svg width="24" height="24" stroke-width="1.5" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"> <path d="M3 9.5L12 4L21 9.5" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M5 20H19" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M10 9L14 9" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M6 17L6 12" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M10 17L10 12" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M14 17L14 12" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M18 17L18 12" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> </svg>`, "資産"],
    ["history", `<svg width="24" height="24" viewBox="0 0 24 24" stroke-width="1.5" fill="none" xmlns="http://www.w3.org/2000/svg"> <path d="M12 6L12 12L18 12" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M21.8883 10.5C21.1645 5.68874 17.013 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22C16.1006 22 19.6248 19.5318 21.1679 16" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M17 16H21.4C21.7314 16 22 16.2686 22 16.6V21" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> </svg>`, "履歴"],
    ["settings", `<svg width="24" height="24" stroke-width="1.5" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"> <path d="M12 15C13.6569 15 15 13.6569 15 12C15 10.3431 13.6569 9 12 9C10.3431 9 9 10.3431 9 12C9 13.6569 10.3431 15 12 15Z" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> <path d="M19.6224 10.3954L18.5247 7.7448L20 6L18 4L16.2647 5.48295L13.5578 4.36974L12.9353 2H10.981L10.3491 4.40113L7.70441 5.51596L6 4L4 6L5.45337 7.78885L4.3725 10.4463L2 11V13L4.40111 13.6555L5.51575 16.2997L4 18L6 20L7.79116 18.5403L10.397 19.6123L11 22H13L13.6045 19.6132L16.2551 18.5155C16.6969 18.8313 18 20 18 20L20 18L18.5159 16.2494L19.6139 13.598L21.9999 12.9772L22 11L19.6224 10.3954Z" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"/> </svg>`, "設定"],
  ];
  return `<nav class="nav" aria-label="メインメニュー">${items.map(([id, icon, label]) => `
    <button data-view="${id}" class="${view === id ? "active" : ""}">
      <span aria-hidden="true">${icon}</span><small>${label}</small>
    </button>`).join("")}</nav>`;
}

function shell(content) {
  const showMonthSelector = Boolean(state) && !["home", "memo", "assets", "settings", "offline-expense"].includes(view);
  root.innerHTML = `
    <aside class="sidebar">
      <div class="brand"><span>ふ</span><div><strong>ふたり家計簿</strong><small>ふたりの支出と精算</small></div></div>
      ${nav()}
    </aside>
    <main class="${showMonthSelector ? "" : "home-main"}">
      ${showMonthSelector ? `<header class="topbar">
        <button class="icon-button" data-month-shift="-1" aria-label="前の月">‹</button>
        <button class="month-title" data-month-picker>${monthLabel(displayedMonth())} <small>⌄</small></button>
        <button class="icon-button" data-month-shift="1" aria-label="次の月">›</button>
        ${view === "expenses" ? `<button class="today-month" data-current-month>今月</button>` : ""}
      </header>` : ""}
      <section class="content${view === "history" || view === "settings" ? ` ${view}-content` : ""}">${content}</section>
    </main>
    <div class="mobile-nav">${nav()}</div>
    <div id="chart-tooltip" class="chart-tooltip" role="tooltip"></div>
    ${monthPickerOpen ? monthPicker() : ""}`;
}

function monthPicker() {
  const monthKeys = [...new Set([
    ...state.months.map((item) => item.key),
    ...state.expenses.map((item) => item.targetMonth),
    ...state.salaries.map((item) => item.targetMonth),
    ...state.otherIncomes.map((item) => item.targetMonth),
    displayedMonth()
  ])].filter((key) => monthKeyPattern.test(key)).sort((a, b) => b.localeCompare(a));
  return `<div class="app-modal" role="dialog" aria-modal="true" aria-labelledby="month-picker-title">
    <button type="button" class="modal-backdrop" data-close-month-picker aria-label="閉じる"></button>
    <section class="card modal-panel month-picker-panel">
      <div class="modal-heading"><h2 id="month-picker-title">年月を選択</h2><button type="button" class="close" data-close-month-picker aria-label="閉じる">×</button></div>
      <label>開く年月<span class="month-picker-select-wrap"><select id="month-picker-select">${monthKeys.map((key) => `<option value="${key}" ${key === displayedMonth() ? "selected" : ""}>${monthLabel(key)}</option>`).join("")}</select></span></label>
      <p class="muted">登録済みの月から選択できます。</p>
      <div class="month-picker-actions"><button type="button" class="secondary month-picker-cancel" data-close-month-picker>キャンセル</button></div>
    </section>
  </div>`;
}

function emptyMonth() {
  const hasTemplates = state.recurringExpenses.some((item) => item.isActive !== false);
  return `<div class="empty-state card">
    <span class="empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg></span>
    <p class="eyebrow">新しい月</p>
    <h1>${monthLabel(displayedMonth())}の家計簿は<br>まだありません</h1>
    <p>支出実績は空のまま、現在のメンバーと負担割合で始められます。</p>
    <button class="primary wide" data-start-month="template" ${hasTemplates ? "" : "disabled"}>固定費テンプレートを使って開始する</button>
    ${hasTemplates ? "" : `<small class="template-hint">固定費テンプレートを登録すると利用できます</small>`}
    <button class="secondary wide" data-start-month="inherit">前月の設定を引き継いで開始する</button>
    <button class="secondary wide" data-start-month="new">この月の家計簿を開始する</button>
    ${view === "expenses" && offlineExpenseAvailable() ? `<button class="secondary wide" data-view="offline-expense">支出を先に入力する</button>` : ""}
  </div>`;
}

function home() {
  const summary = overallSummary();
  const trendEnd = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit" }).format(new Date());
  const firstMonth = summary.records.find((item) => item.key <= trendEnd)?.key || trendEnd;
  const monthCount = Math.max(1, (Number(trendEnd.slice(0, 4)) - Number(firstMonth.slice(0, 4))) * 12 + Number(trendEnd.slice(5)) - Number(firstMonth.slice(5)) + 1);
  const trendRecords = Array.from({ length: trendPeriod || monthCount }, (_, index) => {
    const key = shiftMonth(trendEnd, index - (trendPeriod || monthCount) + 1);
    const record = summary.records.find((item) => item.key === key);
    return record || { key, salary: 0, expense: 0 };
  });
  const visibleTrendRecords = trendRecords.slice(trendPeriod ? -trendPeriod : 0);
  const trendScale = calculateChartScale(Math.max(...visibleTrendRecords.flatMap((item) => [item.salary, item.expense]), 1));
  const cashFlow = calculateCashFlowSummary(visibleTrendRecords.at(-1));
  const categoryRecords = (series) => {
    return Array.from({ length: Math.max(12, trendPeriod || monthCount) }, (_, index) => {
      const key = shiftMonth(trendEnd, index - Math.max(12, trendPeriod || monthCount) + 1);
      const segments = series.map(() => 0);
      activeExpenses(state, key).forEach((expense) => {
        const diningOut = expenseMatchesCategory(expense, state.categories, ["外食"])
          || (expenseMatchesCategory(expense, state.categories, ["食費"]) && /外食/.test(expense.description || ""));
        const segmentIndex = series.findIndex((segment) => segment.label === "外食"
          ? diningOut
          : !(segment.label === "食費" && diningOut) && expenseMatchesCategory(expense, state.categories, segment.keywords));
        if (segmentIndex >= 0) segments[segmentIndex] += expense.amount;
      });
      return {
        key, segments, amount: segments.reduce((sum, amount) => sum + amount, 0)
      };
    });
  };
  const energySeries = [
    { label: "電気・ガス", keywords: ["電気", "ガス"], barClass: "expense" },
    { label: "水道", keywords: ["水道"], barClass: "water" }
  ];
  const foodSeries = [
    { label: "食費", keywords: ["食費"], barClass: "food" },
    { label: "外食", keywords: ["外食"], barClass: "dining" }
  ];
  const energyRecords = categoryRecords(energySeries);
  const foodRecords = categoryRecords(foodSeries);
  const assetOwners = activeMembers().slice(0, 2);
  // A・Bそれぞれの資産の推移（合計と同じ目盛りで描き、どちらが増えているか比べられるようにする）
  const ownerAmount = (record, owner) => record?.segments
    .filter((segment) => segment.memberId === owner.id)
    .reduce((sum, segment) => sum + segment.amount, 0) || 0;
  const assetRecords = assetTrendRecords();
  const assetTrend = trimAssetTrendStart(assetRecords, assetOwners, ownerAmount);
  const latestAsset = assetRecords.at(-1);
  const assetTrendStart = assetTrend[0]?.date.slice(0, 7);
  const assetTrendEnd = latestAsset?.date.slice(0, 7);
  const assetAxisStart = Date.parse(`${assetTrendStart}-01`);
  const assetAxisEnd = assetTrendEnd ? Date.parse(`${shiftMonth(assetTrendEnd, 1)}-01`) : assetAxisStart;
  const assetDateX = (date) => 4 + (Date.parse(date) - assetAxisStart) / (assetAxisEnd - assetAxisStart) * 92;
  const assetPositions = assetTrend.map((item) => assetDateX(item.date));
  const monthIndex = (month) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
  const monthSpan = assetTrendStart && assetTrendEnd ? monthIndex(assetTrendEnd) - monthIndex(assetTrendStart) : 0;
  const tickIntervals = Math.min(4, monthSpan);
  const assetMonthTicks = assetTrendStart ? Array.from({ length: tickIntervals + 1 }, (_, index) =>
    shiftMonth(assetTrendStart, tickIntervals ? Math.round(index * monthSpan / tickIntervals) : 0)
  ) : [];
  const assetSpansYears = assetTrendStart?.slice(0, 4) !== assetTrendEnd?.slice(0, 4);
  const previousAsset = previousAssetRecord(assetRecords);
  const assetComparisonLabel = previousAsset
    ? `前月比（${recordDateLabel(previousAsset.date)}比）`
    : "比較データなし";
  const currentAssets = state.assetAccounts.filter((item) => !item.deletedAt);
  const assetChangeLabel = latestAsset && previousAsset
    ? `${assetComparisonLabel} ${signedYenLabel(latestAsset.total - previousAsset.total)}`
    : "比較データなし";
  const latestAssetRecordDate = latestAsset?.date
    || currentAssets.map((item) => item.asOfDate).filter(Boolean).sort().at(-1);
  const assetRecordLabel = latestAssetRecordDate ? `最新記録 ${recordDateLabel(latestAssetRecordDate)}` : "記録日なし";
  const assetComposition = assetOwners.flatMap((owner) => ["現金", "証券"].map((type) => ({
    label: `${owner.shortName}・${type}`,
    amount: currentAssets
      .filter((account) => account.memberId === owner.id && account.type === type)
      .reduce((sum, account) => sum + Number(account.balance || 0), 0)
  })));
  const currentAssetTotal = currentAssets.length
    ? currentAssets.reduce((sum, account) => sum + Number(account.balance || 0), 0)
    : (latestAsset?.total ?? 0);
  // 線はふたり別だけにして目盛りを絞る（合計は上の数字と点のツールチップで見る）
  const assetLines = calculateMultiLineChart(assetOwners.map((owner) => assetTrend.map((item) => ownerAmount(item, owner))), assetPositions);
  const assetSummary = [
    { label: "合計", amount: latestAsset?.total || 0, previous: previousAsset?.total, className: "total" },
    ...assetOwners.map((owner, index) => ({
      label: owner.shortName, amount: ownerAmount(latestAsset, owner),
      previous: previousAsset ? ownerAmount(previousAsset, owner) : undefined, className: `owner-${index}`
    }))
  ];
  const assetChange = (item) => item.previous === undefined ? "比較データなし"
    : `<em>${assetComparisonLabel} </em>${signedYenLabel(item.amount - item.previous)}`;
  const assetChangeClass = (item) => item.previous === undefined || item.amount === item.previous ? "" : item.amount > item.previous ? "is-up" : "is-down";
  let compositionEnd = 0;
  const compositionGradient = assetComposition.map((item, index) => {
    const start = compositionEnd;
    compositionEnd += currentAssetTotal ? item.amount / currentAssetTotal * 100 : 0;
    return `var(--asset-${index + 1}) ${start}% ${compositionEnd}%`;
  }).join(", ");
  const chartLabelStep = trendPeriod ? (trendPeriod > 12 ? 2 : 1) : Math.max(1, Math.ceil(visibleTrendRecords.length / 12));
  return `<section class="home-summary summary-only">
      <div class="summary-heading"><h1>家計のまとめ</h1>${trendPeriodSwitch()}</div>
      <div class="summary-grid overview-grid">
        <article class="card overview-kpi"><span>現在の資産総額</span><strong>${yen(currentAssetTotal)}</strong><small>${assetChangeLabel}</small><small class="overview-kpi-meta">${assetRecordLabel}</small></article>
        <article class="card overview-kpi"><span>今月の収支 · ${monthLabel(trendEnd)}</span><strong class="${cashFlow.balance >= 0 ? "positive" : "negative"}">${signedYenLabel(cashFlow.balance)}</strong><small>入力済み分・貯蓄率 ${percentageLabel(cashFlow.savingsRate)}</small></article>
        <article class="card overview-kpi"><span>精算額 · 全期間相殺</span><strong>${yen(summary.amount)}</strong><small>${summary.amount ? `${esc(summary.from.shortName)} → ${esc(summary.to.shortName)}` : "精算は不要です"}</small></article>
      </div>
      <article class="card utility-trend-card income-trend-card">
        <div class="trend-card-head"><div><h2>給与と支出の推移</h2></div></div>
        <p class="trend-context">上部の数値：今月（${monthLabel(trendEnd)}）の入力済み分</p>
        <div class="cashflow-summary">
          <div class="salary-metric"><span>給与</span><strong>${yen(cashFlow.salary)}</strong></div>
          <div class="expense-metric"><span>支出</span><strong>${yen(cashFlow.expense)}</strong></div>
          <div><span>収支</span><strong class="${cashFlow.balance >= 0 ? "positive" : "negative"}">${signedYenLabel(cashFlow.balance)}</strong></div>
          <div><span>貯蓄率</span><strong>${percentageLabel(cashFlow.savingsRate)}</strong></div>
        </div>
        <div class="trend-chart utility-chart income-chart period-${trendPeriod}">${chartGridlines(trendScale, "man")}
          ${visibleTrendRecords.map((item, index) => {
            const chartMonth = Number(item.key.slice(5));
            const chartYear = Number(item.key.slice(0, 4));
            const yearBoundary = index > 0 && chartMonth === 1;
            const itemSummary = calculateCashFlowSummary(item);
            const tooltip = `${monthLabel(item.key)}\n\n給与　${yen(item.salary)}\n支出　${yen(item.expense)}\n収支　${signedYenLabel(itemSummary.balance)}\n貯蓄率　${percentageLabel(itemSummary.savingsRate)}`;
            const showChartMonth = index % chartLabelStep === 0;
            return `<div class="trend-month ${yearBoundary ? "year-boundary" : ""} ${item.key === trendEnd ? "is-current" : ""}" data-chart-tooltip="${esc(tooltip)}" aria-label="${esc(tooltip)}" tabindex="0"><div class="trend-bars">${item.salary > 0 ? `<i class="salary" style="height:${item.salary / trendScale.max * 100}%"></i>` : ""}${item.expense > 0 ? `<i class="expense" style="height:${item.expense / trendScale.max * 100}%"></i>` : ""}</div><small>${showChartMonth ? chartMonth : ""}${showChartMonth && trendPeriod ? "月" : ""}</small><em>${yearBoundary ? chartYear : "&nbsp;"}</em></div>`;
          }).join("")}
        </div>
      </article>
      <div class="home-asset-block">
      <article class="card utility-trend-card home-asset-trend">
        <div class="trend-card-head"><div><h2>資産総額の推移</h2></div></div>
        ${assetTrend.length ? `<div class="asset-trend-summary asset-owner-summary">
          ${assetSummary.map((item) => `<div class="${item.className}"><span><i aria-hidden="true"></i>${esc(item.label)}</span><strong>${yen(item.amount)}</strong><small class="${assetChangeClass(item)}">${assetChange(item)}</small></div>`).join("")}
        </div>
        <div class="asset-line-chart">
          ${chartGridlines(assetLines, "man")}
          <div class="asset-line-plot">
            ${assetTrend.length > 1 ? `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${assetLines.series.map((points, index) => `<polyline class="owner-${index}" points="${points.map((point) => `${point.x},${100 - point.y}`).join(" ")}" />`).join("")}</svg>` : ""}
            ${assetTrend.map((item, index) => {
              const x = assetPositions[index];
              const left = index === 0 ? 0 : (assetPositions[index - 1] + x) / 2;
              const right = index === assetTrend.length - 1 ? 100 : (x + assetPositions[index + 1]) / 2;
              const tooltip = `${recordDateLabel(item.date)}\n\n総資産　${yen(item.total)}\n${assetOwners.map((owner) => `${owner.shortName}　${yen(ownerAmount(item, owner))}`).join("\n")}\n\n${item.segments.map((segment, segmentIndex) => `${assetComposition[segmentIndex].label}　${yen(segment.amount)}`).join("\n")}`;
              // 記録が詰まると点が団子になるため、点は最新と、触れている日だけに出す
              const dots = assetLines.series.map((points, ownerIndex) =>
                `<span class="asset-owner-dot owner-${ownerIndex}" style="left:${(x - left) / (right - left) * 100}%;bottom:${points[index].y}%" aria-hidden="true"></span>`
              ).join("");
              return `<button type="button" class="asset-line-point${index === assetTrend.length - 1 ? " is-latest" : ""}" style="left:${left}%;width:${right - left}%" data-x="${x}" data-chart-tooltip="${esc(tooltip)}" aria-label="${esc(tooltip)}">${dots}</button>`;
            }).join("")}
            ${assetMonthTicks.map((month) => `<small class="asset-line-date" style="left:${assetDateX(`${month}-01`)}%">${assetSpansYears ? month.replace("-", "/") : `${Number(month.slice(5))}月`}</small>`).join("")}
          </div>
        </div>
        <div class="asset-line-legend" aria-hidden="true">${assetOwners.map((owner, index) => `<span class="owner-${index}">${esc(owner.shortName)}</span>`).join("")}</div>` : `<p class="chart-empty">資産残高を登録すると、総資産の増減をここで確認できます。</p>`}
      </article>
        <article class="card asset-composition-card">
          <h2>現在の資産内訳</h2>
          <div class="asset-composition">
            <div class="asset-donut" style="background:${currentAssetTotal ? `conic-gradient(${compositionGradient})` : "var(--surface-2)"}" data-chart-tooltip="${esc(`家計全体の総資産\n${yen(currentAssetTotal)}`)}"><div><small>資産内訳</small></div></div>
            <div class="composition-legend">${assetComposition.map((item, index) => `<div class="asset-${index + 1}" data-chart-tooltip="${esc(`${item.label}\n${yen(item.amount)}\n${currentAssetTotal ? (item.amount / currentAssetTotal * 100).toFixed(1) : "0.0"}%`)}"><span>${esc(item.label)}</span><strong>${yen(item.amount)}</strong><small>${currentAssetTotal ? (item.amount / currentAssetTotal * 100).toFixed(1) : "0.0"}%</small></div>`).join("")}</div>
          </div>
        </article>
      </div>
      <div class="home-category-grid">
        ${categoryTrendCard("電気・ガス・水道", energyRecords, energySeries, trendEnd, firstMonth, 0)}
        ${categoryTrendCard("食費・外食", foodRecords, foodSeries, trendEnd, firstMonth)}
      </div>

    </section>`;
}

function selectedExpenseDateForMonth() {
  const monthPrefix = `${displayedMonth()}-`;
  if (selectedExpenseDate?.startsWith(monthPrefix)) return selectedExpenseDate;
  const currentDate = today();
  return currentDate.startsWith(monthPrefix) ? currentDate : `${displayedMonth()}-01`;
}

function pauseExpenseCalendar() {
  if (view === "expenses") expenseCalendarAwayAt ??= Date.now();
}

function resumeExpenseCalendar(canReset = true) {
  const awayAt = expenseCalendarAwayAt;
  expenseCalendarAwayAt = null;
  if (!canReset || (awayAt !== null && Date.now() - awayAt < EXPENSE_CALENDAR_RESET_AFTER_MS)) return;
  selectedExpenseDate = today();
  selectDisplayedMonth(selectedExpenseDate.slice(0, 7));
}

function expenseDateLabel(dateKey) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${year}年${month}月${day}日（${weekdayLabels[weekday]}）`;
}

function calendarAmountLabel(amount) {
  const value = Number(amount) || 0;
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  if (absolute < 10000) return `${sign}${new Intl.NumberFormat("ja-JP").format(absolute)}`;
  const unit = absolute >= 100000000 ? 100000000 : 10000;
  const unitLabel = unit === 100000000 ? "億" : "万";
  const scaled = absolute / unit;
  const rounded = scaled < 10 ? Math.round(scaled * 10) / 10 : Math.round(scaled);
  return `${sign}${rounded}${unitLabel}`;
}

function openExpenseSheet(dateKey, id = null, trigger = null) {
  expenseSheetScrollTop = window.scrollY || 0;
  selectedExpenseDate = dateKey;
  editingId = id;
  expenseSheetDirty = false;
  expenseDraft = null;
  expenseContinueEntry = false;
  expenseSheetReturnElement = trigger;
  mobileExpenseSheetOpen = true;
  render();
  updateExpenseViewport();
  document.querySelector('#expense-form input[name="amount"]')?.focus?.();
}

function closeExpenseSheet(discard = false) {
  if (expenseSheetDirty && !discard) {
    document.querySelector("[data-expense-discard-dialog]")?.showModal();
    return false;
  }
  const returnElement = expenseSheetReturnElement;
  const dateKey = selectedExpenseDateForMonth();
  mobileExpenseSheetOpen = false;
  expenseSheetDirty = false;
  formDirty = false;
  editingId = null;
  expenseDraft = null;
  expenseSheetReturnElement = null;
  render();
  setTimeout(() => {
    window.scrollTo?.({ top: expenseSheetScrollTop, left: 0, behavior: "auto" });
    if (returnElement?.isConnected && returnElement.focus) returnElement.focus({ preventScroll: true });
    document.querySelector(`[data-expense-date="${dateKey}"]`)?.focus({ preventScroll: true });
    flushPendingRemoteState();
  }, 0);
  return true;
}

function expenseList() {
  if (!currentMonth()) return emptyMonth();
  let list = expenseSearchOpen ? state.expenses.filter((item) => !item.deletedAt) : expenses();
  if (expenseSearchOpen) {
    if (filters.payerId) list = list.filter((item) => item.payerId === filters.payerId);
    if (filters.categoryId) list = list.filter((item) => item.categoryId === filters.categoryId);
    if (filters.type) list = list.filter((item) => item.expenseType === filters.type);
    if (filters.keyword) list = list.filter((item) => `${item.description} ${item.memo}`.toLowerCase().includes(filters.keyword.toLowerCase()));
  }
  const result = calculation();
  const members = activeMembers();
  const firstMember = members.find((item) => item.id === "member_a") || members[0];
  const secondMember = members.find((item) => item.id === "member_b") || members[1];
  const firstPaid = expenses().filter((item) => item.payerId === firstMember.id).reduce((sum, item) => sum + item.amount, 0);
  const secondPaid = expenses().filter((item) => item.payerId === secondMember.id).reduce((sum, item) => sum + item.amount, 0);
  const firstShared = result.paid[firstMember.id] || 0;
  const secondShared = result.paid[secondMember.id] || 0;
  const firstPersonal = firstPaid - firstShared;
  const secondPersonal = secondPaid - secondShared;
  const monthTotal = expenses().reduce((sum, item) => sum + item.amount, 0);
  const sharedTotal = result.total;
  const personalTotal = monthTotal - sharedTotal;
  const settlementDirection = `${member(result.fromMemberId)?.shortName} → ${member(result.toMemberId)?.shortName}`;
  const selectedDate = selectedExpenseDateForMonth();
  const dayTotals = Object.fromEntries(expenses().reduce((map, item) => {
    map.set(item.paymentDate, (map.get(item.paymentDate) || 0) + Number(item.amount || 0));
    return map;
  }, new Map()));
  const dayCounts = Object.fromEntries(expenses().reduce((map, item) => {
    map.set(item.paymentDate, (map.get(item.paymentDate) || 0) + 1);
    return map;
  }, new Map()));
  const selectedDayExpenses = expenses().filter((item) => item.paymentDate === selectedDate)
    .sort((a, b) => a.id.localeCompare(b.id));
  const selectedDayTotal = selectedDayExpenses.reduce((sum, item) => sum + Number(item.amount || 0), 0);
  // 外貨の金額だけで円換算待ちの日は「0」ではなく換算待ちと出す
  const pendingDays = new Set(expenses().filter(isPendingConversion).map((item) => item.paymentDate));
  const calendar = monthCalendarDays(displayedMonth()).map((day) => {
    const hasExpenses = Boolean(dayCounts[day.date]);
    const total = dayTotals[day.date] || 0;
    const selected = day.date === selectedDate;
    const current = day.date === today();
    return `<button type="button" class="calendar-day ${day.inMonth ? "" : "other-month"} ${current ? "is-today" : ""} ${selected ? "is-selected" : ""}" data-expense-date="${day.date}" aria-label="${expenseDateLabel(day.date)}${hasExpenses ? ` ${yen(total)}` : ""}" ${day.inMonth ? "" : "disabled"}><span class="calendar-day-number">${day.day}</span>${hasExpenses ? `<span class="calendar-day-total" title="${yen(total)}">${total === 0 && pendingDays.has(day.date) ? "換算待ち" : calendarAmountLabel(total)}</span>` : ""}</button>`;
  }).join("");
  const filtersMarkup = expenseSearchOpen ? `<section class="card filters expense-search-panel">
      <label>キーワード<input id="filter-keyword" type="search" enterkeyhint="search" value="${esc(filters.keyword)}" placeholder="内容・メモで検索"></label>
      <label>支払った人<select id="filter-payer"><option value="">すべて</option>${activeMembers().map((item) => `<option value="${esc(item.id)}" ${filters.payerId === item.id ? "selected" : ""}>${esc(item.name)}</option>`).join("")}</select></label>
      <label>カテゴリ<select id="filter-category"><option value="">すべて</option>${categoriesByUsage().map((item) => `<option value="${esc(item.id)}" ${filters.categoryId === item.id ? "selected" : ""}>${esc(item.name)}</option>`).join("")}</select></label>
      <label>区分<select id="filter-type"><option value="">すべて</option><option value="shared" ${filters.type === "shared" ? "selected" : ""}>共通</option><option value="personal" ${filters.type === "personal" ? "selected" : ""}>個人</option></select></label>
      <button type="button" class="primary expense-search-apply" data-apply-expense-search>検索する</button>
    </section>` : "";
  const summaryMarkup = `<div class="list-summary">
      <div><span>${esc(firstMember.shortName)}の共通支出</span><strong>${yen(firstShared)}</strong>${firstPersonal ? `<small>個人 ${yen(firstPersonal)}</small>` : ""}</div>
      <div><span>${esc(secondMember.shortName)}の共通支出</span><strong>${yen(secondShared)}</strong>${secondPersonal ? `<small>個人 ${yen(secondPersonal)}</small>` : ""}</div>
      <div><span>共通支出の合計</span><strong>${yen(sharedTotal)}</strong>${personalTotal ? `<small>個人を含めた合計 ${yen(monthTotal)}</small>` : ""}</div>
      <div><span>${esc(result.amount ? `精算額（${settlementDirection}）` : "精算額")}</span><strong>${yen(result.amount)}</strong>${result.amount ? "" : "<small>精算は不要です</small>"}</div>
    </div>`;
  const selectedDayMarkup = `<section class="card selected-day-card">
      <div class="section-title"><div><p class="eyebrow">${expenseDateLabel(selectedDate)}</p><h2>選択日の明細</h2></div><strong class="selected-day-total">日別合計 ${yen(selectedDayTotal)}</strong></div>
      ${selectedDayExpenses.length ? `<div class="mobile-detail-list">${selectedDayExpenses.map((item) => `<div class="mobile-detail-row"><div class="mobile-detail-main"><strong>${esc(category(item.categoryId)?.name || "カテゴリ未設定")}</strong><span>${esc(item.description || category(item.categoryId)?.name || "内容なし")}</span><small>${esc(member(item.payerId)?.shortName || "不明")} · <i class="pill ${esc(item.expenseType)}">${item.expenseType === "shared" ? "共通" : "個人"}</i></small></div><strong class="mobile-detail-amount">${expenseAmountText(item)}${foreignNote(item)}</strong><span class="row-actions"><button data-mobile-edit="${esc(item.id)}" aria-label="${expenseDateLabel(item.paymentDate)}の支出を編集">編集</button><button data-delete="${esc(item.id)}" aria-label="${expenseDateLabel(item.paymentDate)}の支出を削除">削除</button></span></div>`).join("")}</div>` : `<p class="mini-empty">この日の支出はありません</p>`}
    </section>`;
  const mobileSearchRows = list.length ? [...list].sort((a, b) => b.paymentDate.localeCompare(a.paymentDate)).map((item) => `<div class="mobile-result-row"><div><strong>${esc(item.description || category(item.categoryId)?.name || "内容なし")}</strong><small>${esc(item.paymentDate.replaceAll("-", "/"))} · ${esc(category(item.categoryId)?.name || "カテゴリ未設定")} · ${esc(member(item.payerId)?.shortName || "不明")}</small></div><strong>${expenseAmountText(item)}${foreignNote(item)}</strong><span class="row-actions"><button data-mobile-edit="${esc(item.id)}" aria-label="${expenseDateLabel(item.paymentDate)}の支出を編集">編集</button><button data-delete="${esc(item.id)}" aria-label="${expenseDateLabel(item.paymentDate)}の支出を削除">削除</button></span></div>`).join("") : `<p class="mini-empty">条件に一致する支出はありません</p>`;
  const mobileSearchMarkup = expenseSearchOpen ? `<section class="card mobile-search-results"><div class="section-title"><h2>検索結果</h2><span>${list.length}件</span></div>${mobileSearchRows}</section>` : "";
  const mobileMarkup = `<section class="expense-mobile-view">
      <section class="card calendar-card"><div class="calendar-heading"><div><p class="eyebrow">${monthLabel(displayedMonth())}</p><h2>月間カレンダー</h2></div></div><div class="calendar-mode-row"><div class="calendar-mode" role="group" aria-label="カレンダーの操作モード"><button type="button" data-calendar-mode="details" aria-pressed="${expenseCalendarMode === "details"}">明細モード</button><button type="button" data-calendar-mode="input" aria-pressed="${expenseCalendarMode === "input"}">入力モード</button></div><span>${expenseCalendarMode === "input" ? "日付をタップして入力" : "日付をタップして明細を表示"}</span></div><div class="calendar-weekdays">${weekdayLabels.map((label) => `<span>${label}</span>`).join("")}</div><div class="calendar-grid">${calendar}</div><p class="calendar-note"><span class="calendar-key today-key">今日</span><span class="calendar-key selected-key">選択中</span><span>各日の数字はその日の支出合計（円）です。1万円以上は「1.2万」のように短く表示します。正確な金額は下の明細で確認できます</span></p></section>
      ${pendingConversionNotice("mobile")}
      ${selectedDayMarkup}
      ${mobileSearchMarkup}
    </section>`;
  const desktopRows = [...list].sort((a, b) => {
    if (expenseSort === "amount-asc") return Number(a.amount) - Number(b.amount);
    if (expenseSort === "amount-desc") return Number(b.amount) - Number(a.amount);
    return expenseSort === "date-asc"
      ? a.paymentDate.localeCompare(b.paymentDate)
      : b.paymentDate.localeCompare(a.paymentDate);
  });
  const sortButton = (field, label) => {
    const arrow = expenseSort === `${field}-asc` ? "↑" : expenseSort === `${field}-desc` ? "↓" : "↕";
    const current = arrow === "↑" ? "昇順" : arrow === "↓" ? "降順" : "未選択";
    const next = arrow === "↑" ? "降順" : "昇順";
    return `<button type="button" class="table-sort ${arrow === "↕" ? "" : "active"}" data-expense-sort="${field}" aria-label="${label}：${current}。押すと${next}">${label}<span aria-hidden="true">${arrow}</span></button>`;
  };
  const desktopMarkup = `<div class="expense-desktop-view"><section class="card expense-table">
      ${list.length ? `<div class="table-head">${sortButton("date", "支払日")}<span>内容</span><span>支払った人</span><span>区分</span>${sortButton("amount", "金額")}<span></span></div>
      ${desktopRows.map((item) => `<div class="table-row">
        <span>${esc(item.paymentDate.replaceAll("-", "/"))}</span><span><strong>${esc(item.description || category(item.categoryId)?.name)}</strong><small>${esc(category(item.categoryId)?.name)}</small></span>
        <span>${esc(member(item.payerId)?.shortName)}</span><span><i class="pill ${esc(item.expenseType)}">${item.expenseType === "shared" ? "共通" : "個人"}</i></span><strong>${expenseAmountText(item)}${foreignNote(item)}</strong>
        <span class="row-actions"><button data-edit="${esc(item.id)}" aria-label="編集">編集</button><button data-delete="${esc(item.id)}" aria-label="削除">削除</button></span>
      </div>`).join("")}` : `<div class="mini-empty"><p>条件に一致する支出はありません</p></div>`}
    </section></div>`;
  return `<div class="expenses-page"><div class="page-heading"><div><p class="eyebrow">${monthLabel(displayedMonth())}</p><h1>支出管理</h1></div><div class="heading-actions"><button class="primary compact expense-desktop-add" data-view="add">＋ 支出を追加</button><button class="secondary compact expense-search-toggle" data-toggle-expense-search>${expenseSearchOpen ? "検索を閉じる" : "検索"}</button></div></div>
    ${filtersMarkup}
    ${summaryMarkup}
    ${mobileMarkup}
    ${pendingConversionNotice("desktop")}
    ${desktopMarkup}</div>`;
}

function expenseForm(sheet = false, offline = false) {
  if (!offline && !currentMonth()) return emptyMonth();
  const source = expenseEntryState();
  const members = activeMembers(source);
  const categories = categoriesByUsage(source);
  const old = !offline && editingId ? state.expenses.find((item) => item.id === editingId) : null;
  const localPayer = offlineExpenseAvailable() ? readLocal(LAST_OFFLINE_PAYER_KEY) : null;
  const payerId = members.some((item) => item.id === localPayer) ? localPayer : source.settings.lastPayerId;
  const targetMonth = state ? displayedMonth() : today().slice(0, 7);
  const item = old || {
    paymentDate: state ? selectedExpenseDateForMonth() : today(), targetMonth, payerId,
    amount: "", categoryId: "", currency: preferredCurrency(),
    description: "", memo: "", expenseType: "shared", includeInSettlement: true
  };
  if (sheet) return `<div class="app-modal expense-sheet-modal" role="dialog" aria-modal="true" aria-labelledby="expense-sheet-title">
    <button type="button" class="modal-backdrop" data-close-expense-sheet aria-label="入力画面を閉じる"></button>
    <form id="expense-form" class="card modal-panel expense-sheet" data-expense-sheet data-payment-date="${esc(item.paymentDate)}" data-target-month="${esc(item.targetMonth)}" novalidate>
      <div class="modal-heading"><div><p class="eyebrow">${old ? "支出を編集" : "支出を追加"}</p><h2 id="expense-sheet-title">${expenseDateLabel(item.paymentDate)}</h2></div><button type="button" class="close" data-close-expense-sheet aria-label="閉じる">×</button></div>
      <p class="expense-sheet-hint">${old ? "既存の内容を確認して変更できます" : "この日付を支払日に設定しています"}</p>
      ${old ? `<label>支払日<input type="date" name="paymentDate" value="${esc(item.paymentDate)}" required></label>` : ""}
      <fieldset><legend>支払った人</legend><div class="segmented expense-payer-choices">${members.map((m) => `<label><input type="radio" name="payerId" value="${esc(m.id)}" ${item.payerId === m.id ? "checked" : ""}><span>${esc(m.shortName)}</span></label>`).join("")}</div></fieldset>
      <fieldset><legend>支出の区分</legend><div class="segmented type"><label><input type="radio" name="expenseType" value="shared" ${item.expenseType === "shared" ? "checked" : ""}><span>ふたりの共通支出</span></label><label><input type="radio" name="expenseType" value="personal" ${item.expenseType === "personal" ? "checked" : ""}><span>個人支出</span></label></div></fieldset>
      <div class="field amount-field"><label for="sheet-amount">金額</label><div class="amount-input-row">${currencyControl(item)}<input id="sheet-amount" name="amount" type="text" inputmode="decimal" enterkeyhint="done" autocomplete="off" data-money-input ${(item.currency || "JPY") === "JPY" ? "data-money-rounded" : ""} value="${esc(hasForeign(item) ? item.foreignAmount : item.amount)}" placeholder="0" aria-describedby="form-error" required autofocus></div><small data-amount-hint="端数は四捨五入・返金は先頭に−">${(item.currency || "JPY") === "JPY" ? "端数は四捨五入・返金は先頭に−" : "外貨は小数（例：12.50）も入力できます"}</small></div>
      ${foreignLine(item)}
      <label class="expense-category-field">カテゴリ<select name="categoryId" aria-describedby="form-error" required><option value="" disabled ${item.categoryId ? "" : "selected"}>選択してください</option>${categories.filter((itemCategory) => itemCategory.isActive || itemCategory.id === item.categoryId).map((itemCategory) => `<option value="${esc(itemCategory.id)}" ${item.categoryId === itemCategory.id ? "selected" : ""}>${esc(itemCategory.name)}</option>`).join("")}</select></label>
      <div class="expense-category-shortcuts" role="group" aria-label="よく使うカテゴリ">${shortcutCategories(source).map((itemCategory) => `<button type="button" data-expense-category="${esc(itemCategory.id)}" aria-pressed="${item.categoryId === itemCategory.id}">${esc(itemCategory.name)}</button>`).join("")}</div>
      <label>内容（任意）<input name="description" value="${esc(item.description)}" placeholder="例：スーパーで食材"></label>
      <details class="expense-sheet-details"${old && item.paymentDate.slice(0, 7) !== item.targetMonth ? " open" : ""}><summary>${item.memo || (old && item.paymentDate.slice(0, 7) !== item.targetMonth) ? "補足を編集（入力あり）" : "補足を入力"}</summary><div class="expense-sheet-detail-fields">
        <div class="form-grid">
          ${old ? "" : `<label>支払日<input type="date" name="paymentDate" value="${esc(item.paymentDate)}" required></label>`}
          <label>対象年月<input type="month" name="targetMonth" value="${esc(item.targetMonth)}" required></label>
        </div>
        <label>メモ（任意）<textarea name="memo" rows="2" placeholder="補足があれば入力">${esc(item.memo)}</textarea></label>
      </div></details>
      ${old ? "" : `<label class="continue expense-continue"><input type="checkbox" name="continue" ${expenseContinueEntry ? "checked" : ""}> 保存後も続けて入力する</label>`}
      <div id="form-error" class="form-error" role="alert" aria-live="polite"></div>
      <div class="modal-actions expense-sheet-actions"><button type="button" class="secondary" data-close-expense-sheet>キャンセル</button><button type="submit" class="primary save">${old ? "変更を保存" : "保存する"}</button></div>
    </form>
    <div class="money-keyboard-tools" role="group" aria-label="金額の計算"><button type="button" data-money-operator="+" aria-label="足し算を追加">＋</button><button type="button" data-money-operator="-" aria-label="引き算を追加">−</button><button type="button" data-money-operator="×" aria-label="掛け算を追加">×</button><button type="button" data-money-operator="÷" aria-label="割り算を追加">÷</button><button type="button" data-money-action="calculate">計算</button><button type="button" data-money-action="done">完了</button></div>
    <dialog class="card expense-discard-dialog" data-expense-discard-dialog aria-labelledby="expense-discard-title" aria-describedby="expense-discard-description">
      <h2 id="expense-discard-title">入力をやめますか？</h2>
      <p id="expense-discard-description">入力中の内容は保存されません。</p>
      <div class="modal-actions"><button type="button" class="secondary" data-keep-expense-sheet>入力を続ける</button><button type="button" class="primary" data-discard-expense-sheet>破棄して閉じる</button></div>
    </dialog>
  </div>`;
  return `<div class="form-page"><div class="page-heading"><div><p class="eyebrow">${old ? "支出を編集" : monthLabel(targetMonth)}</p><h1>${old ? "支出を編集" : "支出を追加"}</h1></div><button class="close" data-view="${offline ? "expenses" : returnFromAddView}" aria-label="閉じる">×</button></div>
    ${offline ? `<p class="notice warning">この端末に保存します。対象月の家計簿を開始し、つながると送信されます。</p>` : ""}
    <form id="expense-form" class="card expense-form" ${offline ? "data-offline-expense" : ""} novalidate>
      <div class="field amount-field"><label for="amount">金額</label><div class="amount-input-row">${currencyControl(item)}<input id="amount" name="amount" type="text" inputmode="decimal" data-money-input value="${esc(hasForeign(item) ? item.foreignAmount : item.amount)}" placeholder="0" required autofocus></div><small data-amount-hint="調整や返金は「-70000」のように入力できます">${(item.currency || "JPY") === "JPY" ? "調整や返金は「-70000」のように入力できます" : "外貨は小数（例：12.50）も入力できます"}</small></div>
      ${foreignLine(item)}
      <fieldset><legend>支払った人</legend><div class="segmented">${members.map((m) => `<label><input type="radio" name="payerId" value="${esc(m.id)}" ${item.payerId === m.id ? "checked" : ""}><span>${esc(m.shortName)}</span></label>`).join("")}</div></fieldset>
      <fieldset><legend>支出の区分</legend><div class="segmented type"><label><input type="radio" name="expenseType" value="shared" ${item.expenseType === "shared" ? "checked" : ""}><span>ふたりの共通支出</span></label><label><input type="radio" name="expenseType" value="personal" ${item.expenseType === "personal" ? "checked" : ""}><span>個人支出</span></label></div></fieldset>
      <div class="form-grid">
        <label>支払日<input type="date" name="paymentDate" value="${esc(item.paymentDate)}" required></label>
        <label>対象年月<input type="month" name="targetMonth" value="${esc(item.targetMonth)}" required></label>
        <label>カテゴリ<select name="categoryId" required>${item.categoryId ? "" : `<option value="" selected disabled>選択してください</option>`}${categories.filter((category) => category.isActive || category.id === item.categoryId).map((category) => `<option value="${esc(category.id)}" ${item.categoryId === category.id ? "selected" : ""}>${esc(category.name)}</option>`).join("")}</select></label>
        <label>支出内容<input name="description" value="${esc(item.description)}" placeholder="例：スーパーで食材"></label>
      </div>
      <label>メモ（任意）<textarea name="memo" rows="2" placeholder="補足があれば入力">${esc(item.memo)}</textarea></label>
      <div id="form-error" class="form-error" role="alert"></div>
      <button type="submit" class="primary save">${old ? "変更を保存" : offline ? "端末に保存する" : "この支出を登録"}</button>
      ${old ? `<button type="button" class="secondary" data-cancel-edit>キャンセル</button>` : `<label class="continue"><input type="checkbox" name="continue"> 登録後も続けて入力する</label>`}
    </form></div>`;
}

function history() {
  const rows = [...state.months].sort((a, b) => b.key.localeCompare(a.key));
  const tabs = `<div class="history-tabs" role="tablist" aria-label="履歴の種類"><button type="button" role="tab" aria-selected="${historyTab === "months"}" data-history-tab="months">月ごと</button><button type="button" role="tab" aria-selected="${historyTab === "changes"}" data-history-tab="changes">変更履歴</button></div>`;
  if (historyTab === "changes") {
    return `<div class="page-heading"><div><p class="eyebrow">いつ・何を変えたか</p><h1>家計簿の履歴</h1></div></div>${tabs}<div class="change-log">${changesView()}</div>`;
  }
  return `<div class="page-heading"><h1>家計簿の履歴</h1></div>${tabs}
    <section class="history-list">${rows.length ? rows.map((month) => {
      const items = activeExpenses(state, month.key);
      const result = calculateSettlement(items, activeMembers(), month.shares, state.settings.rounding);
      return `<button class="card history-row" data-open-month="${esc(month.key)}">
        <span class="month-badge">${esc(month.key.split("-")[0])}<strong>${Number(month.key.split("-")[1])}月</strong></span>
        <span><small>共通支出</small><strong>${yen(result.total)}</strong></span>
        <span><small>精算結果</small><strong>${esc(settlementText(result))}</strong></span>
        <b>›</b>
      </button>`;
    }).join("") : `<div class="empty-state card"><h2>履歴はまだありません</h2></div>`}</section>`;
}

function reports() {
  const records = [...state.months].sort((a, b) => a.key.localeCompare(b.key)).map((month) => {
    const items = activeExpenses(state, month.key);
    return { key: month.key, total: items.filter((item) => item.expenseType === "shared").reduce((s, i) => s + i.amount, 0), items };
  });
  const current = records.find((item) => item.key === displayedMonth());
  const previous = records.find((item) => item.key === shiftMonth(displayedMonth(), -1));
  const delta = (current?.total || 0) - (previous?.total || 0);
  const max = Math.max(...records.map((item) => item.total), 1);
  const cats = state.categories.map((cat) => ({
    name: cat.name, total: expenses().filter((item) => item.categoryId === cat.id).reduce((s, i) => s + i.amount, 0)
  })).filter((item) => item.total).sort((a, b) => b.total - a.total);
  return `<div class="page-heading"><div><p class="eyebrow">支出の傾向</p><h1>レポート</h1></div></div>
    <div class="metric-grid"><article class="card metric"><span>この月の共通支出</span><strong>${yen(current?.total)}</strong><small>前月比 ${delta >= 0 ? "+" : ""}${yen(delta)}</small></article><article class="card metric"><span>登録した月の合計</span><strong>${yen(records.reduce((s, i) => s + i.total, 0))}</strong><small>${records.length}か月</small></article></div>
    <div class="two-column"><section class="card panel"><h2>月別支出</h2><div class="chart-scroll" role="region" aria-label="月別支出グラフ" tabindex="0"><div class="month-chart" style="--chart-columns:${records.length}">${records.length ? records.map((item) => `<div><span style="height:${Math.max(4, item.total / max * 100)}%"></span><small>${Number(item.key.slice(5))}月</small></div>`).join("") : "<p>データがありません</p>"}</div></div></section>
    <section class="card panel"><h2>${monthLabel(displayedMonth())}のカテゴリ</h2>${cats.map((item) => `<div class="report-line"><span>${esc(item.name)}</span><strong>${yen(item.total)}</strong></div>`).join("") || '<p class="muted">データがありません</p>'}</section></div>`;
}

function salary() {
  const members = activeMembers();
  const salaryTotals = calculateSalaryTotals(state.salaries, members, displayedMonth());
  const otherIncomes = state.otherIncomes.filter((item) => item.targetMonth === displayedMonth());
  const otherIncomeTotal = otherIncomes.reduce((sum, item) => sum + item.amount, 0);
  const incomeTotal = salaryTotals.total + otherIncomeTotal;
  const expenseTotal = expenses().reduce((sum, item) => sum + item.amount, 0);
  return `<div class="salary-page"><div class="page-heading"><div><p class="eyebrow">${monthLabel(displayedMonth())}</p><h1>給与</h1></div></div>
    <div class="salary-summary">
      <article class="salary-total">
        <span>この月の世帯収入</span>
        <strong data-salary-total>${salaryMoney(incomeTotal)}</strong>
        <small>給与・賞与・その他の収入の合計</small>
      </article>
      <article class="card salary-balance">
        <span>支出差引後</span>
        <strong data-salary-balance class="${incomeTotal - expenseTotal < 0 ? "negative" : ""}">${salaryMoney(incomeTotal - expenseTotal)}</strong>
        <small data-salary-balance-caption>収入 ${salaryMoney(incomeTotal)} − 支出 ${salaryMoney(expenseTotal)}</small>
      </article>
    </div>
    <form id="salary-form" class="card salary-form" data-target-month="${esc(displayedMonth())}">
      <div class="section-title"><h2>給与（手取り）</h2><span>${monthLabel(displayedMonth())}</span></div>
      <div class="salary-inputs">
        ${members.map((item) => `<label class="salary-input">
          <span>${esc(item.name)}の給与</span>
          <div><b>¥</b><input name="salary_${esc(item.id)}" type="text" inputmode="numeric" data-money-input data-money-grouped value="${inputAmountLabel(salaryTotals.salaryByMember[item.id])}" placeholder="金額を入力" aria-label="${esc(item.name)}の給与"></div>
        </label>`).join("")}
      </div>
      <div class="salary-section-heading"><h2>賞与（手取り）</h2><span>給与合計に含まれます</span></div>
      <div class="salary-inputs bonus-inputs">
        ${members.map((item) => `<label class="salary-input bonus">
          <span>${esc(item.name)}の賞与</span>
          <div><b>¥</b><input name="bonus_${esc(item.id)}" type="text" inputmode="numeric" data-money-input data-money-grouped value="${inputAmountLabel(salaryTotals.bonusByMember[item.id])}" placeholder="金額を入力" aria-label="${esc(item.name)}の賞与"></div>
        </label>`).join("")}
      </div>
      <p class="muted">給与・賞与は精算計算には含まれません。毎月の収支を確認するための記録です。</p>
      <div id="salary-error" class="form-error" role="alert"></div>
    </form>
    <section class="other-income-section">
      <div class="other-income-heading"><div><strong>その他の収入</strong><small>祝い金など、臨時の収入</small></div><button data-add-other-income>＋ 追加</button></div>
      ${otherIncomes.length ? `<div class="other-income-list">${otherIncomes.map((item) => `<div>
        <span><strong>${esc(item.name)}</strong><small>${esc(member(item.memberId)?.shortName)}が受取</small></span>
        <b>${salaryMoney(item.amount)}</b><div class="row-actions"><button data-edit-other-income="${esc(item.id)}">編集</button><button data-delete-other-income="${esc(item.id)}" aria-label="${esc(item.name)}を削除">削除</button></div>
      </div>`).join("")}</div>` : ""}
    </section>
    ${otherIncomeModalOpen ? `<div class="app-modal" role="dialog" aria-modal="true" aria-labelledby="other-income-title">
      <button type="button" class="modal-backdrop" data-close-other-income aria-label="閉じる"></button>
      <form id="other-income-form" class="card modal-panel">
        <div class="modal-heading"><div><p class="eyebrow">臨時の収入</p><h2 id="other-income-title">${editingOtherIncomeId ? "その他の収入を編集" : "その他の収入を追加"}</h2></div><button type="button" class="close" data-close-other-income aria-label="閉じる">×</button></div>
        <label>収入の名称<input name="name" value="${esc(otherIncomes.find((item) => item.id === editingOtherIncomeId)?.name)}" placeholder="例：副業" required autofocus></label>
        <fieldset><legend>受け取った人</legend><div class="segmented">${members.map((item, index) => `<label><input type="radio" name="memberId" value="${esc(item.id)}" ${editingOtherIncomeId ? (otherIncomes.find((income) => income.id === editingOtherIncomeId)?.memberId === item.id ? "checked" : "") : (index === 0 ? "checked" : "")}><span>${esc(item.shortName)}</span></label>`).join("")}</div></fieldset>
        <label>金額<div class="modal-amount"><span>¥</span><input name="amount" type="text" inputmode="numeric" data-money-input data-money-grouped value="${esc(groupedMoneyLabel(otherIncomes.find((item) => item.id === editingOtherIncomeId)?.amount))}" placeholder="金額を入力" required></div></label>
        <div id="other-income-error" class="form-error" role="alert"></div>
        <div class="modal-actions"><button type="button" class="secondary" data-close-other-income>キャンセル</button><button type="submit" class="primary">${editingOtherIncomeId ? "変更を保存" : "追加する"}</button></div>
      </form>
    </div>` : ""}
    </div>`;
}

const ASSET_TYPES = ["現金", "証券"];

function assets() {
  const assetOrder = (account) => {
    const ownerIndex = account.memberId === "member_a" ? 0 : account.memberId === "member_b" ? 1 : 2;
    const typeIndex = account.type === "証券" ? 1 : 0;
    return ownerIndex * 2 + typeIndex;
  };
  const assetColorClass = (account) => {
    const ownerIndex = activeMembers().slice(0, 2).findIndex((owner) => owner.id === account.memberId);
    const typeIndex = account.type === "証券" ? 1 : 0;
    return ownerIndex >= 0 ? `asset-${ownerIndex * 2 + typeIndex + 1}` : "";
  };
  const accounts = state.assetAccounts.filter((item) => !item.deletedAt)
    .sort((a, b) =>
      assetOrder(a) - assetOrder(b)
      || Number(b.balance) - Number(a.balance)
      || String(b.asOfDate || "").localeCompare(String(a.asOfDate || ""))
      || String(a.name || "").localeCompare(String(b.name || ""), "ja")
    );
  const totals = calculateAssetTotals(accounts);
  const editing = editingAssetId
    ? state.assetAccounts.find((item) => item.id === editingAssetId)
    : null;
  return `<div class="assets-page">
    <div class="page-heading"><h1>資産</h1><button class="primary compact" data-add-asset>＋ 資産を追加</button></div>
    <div class="asset-summary">
      <article class="asset-total"><span>現在の資産総額</span><strong>${yen(totals.total)}</strong><small>${accounts.length}口座・資産</small></article>
      <article class="card panel asset-breakdowns">
        <section class="asset-breakdown"><h2>所有者別の資産</h2>${activeMembers().map((item) => `<div class="report-line"><span>${esc(item.name)}</span><strong>${yen(totals.byMember[item.id] || 0)}</strong></div>`).join("")}${totals.byMember.unassigned ? `<div class="report-line"><span>所有者未設定</span><strong>${yen(totals.byMember.unassigned)}</strong></div>` : ""}</section>
        <section class="asset-breakdown"><h2>種類別の内訳</h2>${Object.entries(totals.byType).length ? Object.entries(totals.byType).map(([type, amount]) => `<div class="report-line"><span>${esc(type)}</span><strong>${yen(amount)}</strong></div>`).join("") : '<p class="muted">資産を追加すると内訳が表示されます。</p>'}</section>
      </article>
    </div>
    <section class="asset-list ${accounts.length ? "card" : ""}">${accounts.length ? `<div class="asset-list-head"><div><h2>登録した資産</h2></div><span>${accounts.length}口座・資産</span></div>${accounts.map((item) => `<article class="asset-row">
      <div class="asset-mark ${assetColorClass(item)}">${esc(item.name.slice(0, 1))}</div><div><strong>${esc(item.name)}</strong><small>${item.memberId ? `${esc(member(item.memberId)?.shortName)}の資産 · ` : "所有者未設定 · "}${esc(item.type)} · ${esc(item.asOfDate)}時点</small>${item.memo ? `<p>${esc(item.memo)}</p>` : ""}</div>
      <div class="asset-actions"><b>${yen(item.balance)}</b><div class="row-actions"><button data-edit-asset="${esc(item.id)}" aria-label="残高と評価日を更新">更新</button><button data-delete-asset="${esc(item.id)}" aria-label="${esc(item.name)}を削除">削除</button></div></div>
    </article>`).join("")}` : `<div class="empty-state card"><span class="empty-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 9 9-9 9-9-9Z"/></svg></span><h2>資産はまだ登録されていません</h2><p>銀行や証券の残高を手入力で記録できます。</p><button class="primary" data-add-asset>最初の資産を追加</button></div>`}</section>
    ${assetModalOpen ? `<div class="app-modal" role="dialog" aria-modal="true" aria-labelledby="asset-modal-title">
      <button type="button" class="modal-backdrop" data-close-asset aria-label="閉じる"></button>
      <form id="asset-form" class="card modal-panel">
        <div class="modal-heading"><div><p class="eyebrow">資産残高</p><h2 id="asset-modal-title">${editing ? "資産を更新" : "資産を追加"}</h2></div><button type="button" class="close" data-close-asset aria-label="閉じる">×</button></div>
        <label>金融機関・資産名<input name="name" value="${esc(editing?.name)}" placeholder="例：サンプル銀行" required></label>
        <fieldset><legend>所有者</legend><div class="segmented">${activeMembers().map((item, index) => `<label><input type="radio" name="memberId" value="${esc(item.id)}" ${editing ? editing.memberId === item.id ? "checked" : "" : index === 0 ? "checked" : ""}><span>${esc(item.shortName)}</span></label>`).join("")}</div></fieldset>
        <div class="form-grid"><label>種類<select name="type">${ASSET_TYPES.map((type) => `<option value="${type}" ${editing?.type === type ? "selected" : ""}>${type}</option>`).join("")}</select></label><label>評価日<input name="asOfDate" type="date" value="${today()}" required></label></div>
        <label>現在残高<div class="modal-amount"><span>¥</span><input name="balance" type="text" inputmode="numeric" data-money-input data-money-grouped value="${esc(editing ? groupedMoneyLabel(editing.balance) : "")}" placeholder="0" required></div></label>
        <label>メモ（任意）<textarea name="memo" rows="2" placeholder="例：普通預金と定期預金の合計">${esc(editing?.memo)}</textarea></label>
        <div id="asset-error" class="form-error" role="alert"></div>
        <div class="modal-actions"><button type="button" class="secondary" data-close-asset>キャンセル</button><button type="submit" class="primary">${editing ? "更新する" : "追加する"}</button></div>
      </form>
    </div>` : ""}
  </div>`;
}

function recurring() {
  const editing = editingRecurringId
    ? state.recurringExpenses.find((item) => item.id === editingRecurringId)
    : null;
  return `<div class="page-heading"><div><p class="eyebrow">毎月の入力を短縮</p><h1>固定費テンプレート</h1></div><div class="heading-actions"><button class="secondary compact" data-view="settings">設定へ戻る</button><button class="primary compact" data-add-recurring>＋ テンプレート追加</button></div></div>
    <div class="notice">家賃や通信費などを登録し、毎月の支出へまとめて追加できます。同じテンプレートの二重登録は防止します。</div>
    ${currentMonth() ? `<div class="recurring-batch"><div><strong>${monthLabel(displayedMonth())}の固定費</strong><small>未追加のテンプレートだけを登録します</small></div><button class="primary compact" data-apply-all-recurring>この月の分をまとめて追加</button></div>` : `<div class="notice warning">固定費の設定はできますが、この月の分を追加するには、支出管理でこの月の家計簿を開始してください。</div>`}
    <section class="card recurring-list">${state.recurringExpenses.length ? state.recurringExpenses.map((item) => {
      const used = expenses().some((expense) => expense.recurringExpenseId === item.id);
      return `<div class="recurring-row"><div><strong>${esc(item.name)}</strong><small>毎月${esc(item.dayOfMonth)}日 · ${esc(member(item.payerId)?.shortName)} · ${esc(category(item.categoryId)?.name)}</small></div><strong>${yen(item.amount)}</strong><button ${used || !currentMonth() ? "disabled" : ""} data-apply-recurring="${esc(item.id)}">${used ? "追加済み" : "この月に追加"}</button><button data-edit-recurring="${esc(item.id)}">編集</button><button data-remove-recurring="${esc(item.id)}">削除</button></div>`;
    }).join("") : `<div class="mini-empty"><p>固定費テンプレートはまだありません</p><button class="primary" data-add-recurring>最初のテンプレートを作る</button></div>`}</section>
    ${recurringModalOpen ? `<div class="app-modal" role="dialog" aria-modal="true" aria-labelledby="recurring-modal-title">
      <button type="button" class="modal-backdrop" data-close-recurring aria-label="閉じる"></button>
      <form id="recurring-form" class="card modal-panel recurring-modal">
        <div class="modal-heading"><div><p class="eyebrow">固定費</p><h2 id="recurring-modal-title">${editing ? "テンプレートを編集" : "テンプレートを追加"}</h2></div><button type="button" class="close" data-close-recurring aria-label="閉じる">×</button></div>
        <div class="form-grid"><label>支出内容<input name="name" value="${esc(editing?.name)}" placeholder="例：家賃" required></label><label>金額<input name="amount" type="text" inputmode="numeric" data-money-input data-money-grouped value="${esc(editing?.amount ? groupedMoneyLabel(editing.amount) : "")}" placeholder="0" required></label></div>
        <fieldset><legend>支払う人</legend><div class="segmented">${activeMembers().map((item, index) => `<label><input type="radio" name="payerId" value="${esc(item.id)}" ${editing ? editing.payerId === item.id ? "checked" : "" : index === 0 ? "checked" : ""}><span>${esc(item.shortName)}</span></label>`).join("")}</div></fieldset>
        <div class="form-grid"><label>カテゴリ<select name="categoryId">${categoriesByUsage().filter((item) => item.isActive || item.id === editing?.categoryId).map((item) => `<option value="${esc(item.id)}" ${editing?.categoryId === item.id ? "selected" : ""}>${esc(item.name)}</option>`).join("")}</select></label><label>毎月の支払日<input name="dayOfMonth" type="number" inputmode="numeric" min="1" max="31" value="${esc(editing?.dayOfMonth || 1)}" required></label></div>
        <fieldset><legend>支出の区分</legend><div class="segmented type"><label><input type="radio" name="expenseType" value="shared" ${editing?.expenseType !== "personal" ? "checked" : ""}><span>ふたりの共通支出</span></label><label><input type="radio" name="expenseType" value="personal" ${editing?.expenseType === "personal" ? "checked" : ""}><span>個人支出</span></label></div></fieldset>
        <div id="recurring-error" class="form-error" role="alert"></div>
        <div class="modal-actions"><button type="button" class="secondary" data-close-recurring>キャンセル</button><button type="submit" class="primary">${editing ? "変更を保存" : "追加する"}</button></div>
      </form>
    </div>` : ""}`;
}

function settings() {
  return `<div class="page-heading"><h1>設定</h1></div>
    <div class="settings-grid">
      <div class="settings-column">
      <section class="card panel"><h2>メンバーと負担割合</h2><p class="muted">負担割合の変更は${currentMonth() ? `${monthLabel(displayedMonth())}と、` : ""}今後作成する月に適用します。</p>
        <form id="member-settings">${activeMembers().map((item) => `<div class="member-setting"><input name="name_${esc(item.id)}" value="${esc(item.name)}" aria-label="名前"><label>比率<input type="number" min="0" name="share_${esc(item.id)}" value="${esc(item.share)}"></label></div>`).join("")}<button class="primary" type="submit">設定を保存</button></form>
      <div class="settings-rounding"><h3>端数処理</h3><label>負担額の計算<select id="rounding"><option value="round" ${state.settings.rounding === "round" ? "selected" : ""}>四捨五入</option><option value="floor" ${state.settings.rounding === "floor" ? "selected" : ""}>切り捨て</option><option value="ceil" ${state.settings.rounding === "ceil" ? "selected" : ""}>切り上げ</option></select></label></div>
      </section>
      <section class="card panel">
        <h2 id="expense-currency-title">支出入力の通貨</h2>
        <p class="muted">通貨メニューに表示する外貨を選べます。円は常に表示されます。</p>
        <form id="expense-currency-settings">
          <fieldset class="expense-currency-options" aria-labelledby="expense-currency-title">
            ${CURRENCIES.filter(([code]) => code !== "JPY").map(([code, name]) => `<label><input type="checkbox" name="currency" value="${code}" ${currencyIsShown(code) ? "checked" : ""}><span>${code} ${esc(name)}</span></label>`).join("")}
          </fieldset>
          <button class="primary" type="submit">表示する通貨を保存</button>
        </form>
      </section>
      <section class="card panel"><h2>固定費テンプレート</h2><p class="muted">家賃や通信費など、毎月の固定費を登録してまとめて追加できます。</p><button class="secondary" data-view="recurring">テンプレートを作成・管理</button></section>
      <section class="card panel backup-card"><h2>保存とバックアップ</h2><p class="muted">保存方式：${esc(storageInfo.method || "ローカルSQLite")}</p><dl class="backup-status"><div><dt>最終保存</dt><dd>${esc(dateTimeLabel(storageInfo.updatedAt))}</dd></div><div><dt>最終バックアップ</dt><dd>${esc(dateTimeLabel(storageInfo.lastBackupAt))}${storageInfo.lastBackupOperation ? `（${esc(backupOperationLabel(storageInfo.lastBackupOperation))}）` : ""}</dd></div><div><dt>自動バックアップ</dt><dd>${storageInfo.autoBackupCount || 0}件</dd></div><div><dt>手動バックアップ</dt><dd>${storageInfo.manualBackupCount || 0}件</dd></div><div><dt>バックアップ先</dt><dd>${esc(storageInfo.backupDirectory || "読み込み中")}</dd></div></dl><div class="button-row"><button class="primary" data-create-backup ${backupBusy ? "disabled" : ""}>バックアップを作成</button><button class="secondary" data-open-backups>バックアップから復元</button></div><details class="backup-details"><summary>詳細</summary><p class="muted">DB：${esc(storageInfo.dbFile || "読み込み中")}</p><div class="button-row"><button class="secondary" data-export>JSONをダウンロード</button><label class="secondary file-button">JSONファイルを読み込む<input id="import-file" type="file" accept="application/json"></label></div></details>${backupBrowserOpen ? `<div class="backup-browser"><h3>バックアップ一覧</h3>${backupList.length ? backupList.map((item) => `<button type="button" class="backup-entry" data-select-backup="${esc(item.fileName)}"><span>${esc(dateTimeLabel(item.createdAt))}</span><strong>${esc(item.kind === "auto" ? "自動" : item.kind === "manual" ? "手動" : item.kind === "pre-restore" ? "復元前" : "旧形式")}</strong><span>${esc(backupOperationLabel(item.operation))}</span><small>${esc(item.fileName)}</small></button>`).join("") : '<p class="muted">有効なバックアップはありません。</p>'}</div>` : ""}${restoreCandidate ? `<div class="restore-confirm"><p>バックアップ作成日時：${esc(dateTimeLabel(restoreCandidate.createdAt))}<br>種別：${esc(restoreCandidate.kind === "auto" ? "自動" : restoreCandidate.kind === "manual" ? "手動" : restoreCandidate.kind === "pre-restore" ? "復元前" : "旧形式")}<br>対象ファイル：${esc(restoreCandidate.fileName)}</p><p>このバックアップの状態へ復元します。現在のデータは復元前バックアップとして保存されます。実行しますか？</p><div class="button-row"><button class="secondary" data-cancel-restore>キャンセル</button><button class="danger" data-confirm-restore ${backupBusy ? "disabled" : ""}>復元する</button></div></div>` : ""}</section>
      </div>
      <div class="settings-column">
      <section class="card panel"><div class="section-title"><h2>カテゴリ</h2><button class="link" data-add-category>＋ 追加</button></div>
        <div class="category-settings">${categoriesByUsage().map((item) => `<div class="category-setting ${item.isActive ? "" : "is-hidden"}"><span class="category-setting-name">${esc(item.name)}</span><small class="category-setting-status">${item.isActive ? "表示中" : "非表示"}</small><button data-toggle-category="${esc(item.id)}" aria-label="${esc(item.name)}を${item.isActive ? "非表示にする" : "再表示する"}">${item.isActive ? "非表示にする" : "再表示する"}</button></div>`).join("")}</div>
      </section>
      </div>
    </div>
    <p class="muted app-version settings-version"><span>アプリの版</span>${esc(appVersionText())}</p>`;
}

// 家計簿のデータがまだ届いていない間の表示。メモはすぐ開ける
function loadingContent() {
  const message = offlineExpenseAvailable() ? "家計簿につながるまで、支出の入力とメモが使えます"
    : offlineMemoOnly ? "家計簿につながるまで、端末に保存したメモが使えます"
    : stateSlow ? "通信に時間がかかっています。メモは今すぐ開けます" : "メモは今すぐ開けます";
  return `<div class="empty-state card loading-state" role="status"><h1>${stateLoadFailed ? "家計簿につながりません" : "家計簿を読み込んでいます"}</h1><p>${message}</p>${offlineExpenseAvailable() ? `<button type="button" class="primary" data-view="offline-expense">支出を入力する</button> ` : ""}<button type="button" class="secondary" data-view="memo">メモを開く</button>${stateLoadFailed ? ` <button type="button" class="link" data-reconnect-state>再接続</button>` : ""}</div>`;
}

function render() {
  const memoNotice = !state && stateLoadFailed ? `<p class="notice warning offline-notice" role="status">家計簿のデータを読み込めません。共有メモの同期状況は右上で確認できます。 <button type="button" class="link" data-reconnect-state>再接続</button></p>` : "";
  const content = view === "offline-expense" ? expenseForm(false, true)
    : !state && view !== "memo" ? loadingContent() : view === "memo" ? `${memoNotice}<div id="memo-mount"></div>` : view === "home" ? home() : view === "expenses" ? expenseList() : view === "add" ? expenseForm()
    : view === "salary" ? salary() : view === "assets" ? assets() : view === "history" ? history() : view === "reports" ? reports()
      : view === "recurring" ? recurring() : settings();
  const outbox = offlineExpenseAvailable() && (view === "expenses" || view === "offline-expense" || (!state && view !== "memo"))
    ? `<div data-expense-outbox aria-live="polite">${expenseOutboxContent()}</div>` : "";
  document.body?.classList.toggle("expense-sheet-open", view === "expenses" && mobileExpenseSheetOpen);
  document.body?.classList.toggle("app-modal-open", assetModalOpen || otherIncomeModalOpen || recurringModalOpen || monthPickerOpen);
  shell(`${outbox}${content}${state && view === "expenses" && mobileExpenseSheetOpen ? expenseForm(true) : ""}`);
  const memoMount = view === "memo" ? document.querySelector("#memo-mount") : null;
  // ほかの画面からメモへ来たときだけ、見出しを最近編集した順に並べ直す
  if (memoMount) sharedMemo()?.mount(memoMount, !memoWasShown);
  memoWasShown = view === "memo";
  updateExpenseViewport();
}

function navigate(target) {
  if (target === "add" && NAV_VIEWS.includes(view)) returnFromAddView = view;
  if (target === "expenses") expenseCalendarAwayAt = null;
  else pauseExpenseCalendar();
  view = target;
  saveLastView(target);
  if (target !== "add") { editingId = null; expenseDraft = null; }
  if (target !== "add") formDirty = false;
  if (target !== "expenses" && target !== "add") {
    expenseSearchOpen = false;
    filters = {};
  }
  render();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openMonthPicker() {
  monthPickerOpen = true;
  render();
}

async function saveExpense(form) {
  const offline = form.dataset.offlineExpense !== undefined;
  const wasEditing = !offline && Boolean(editingId);
  const queue = !wasEditing && offlineExpenseAvailable();
  const fromMobileSheet = mobileExpenseSheetOpen;
  const data = new FormData(form);
  const paymentDate = data.get("paymentDate");
  const targetMonth = data.get("targetMonth") || form.dataset.targetMonth;
  const parsedAmount = parseNumericInput(data.get("amount"));
  const old = wasEditing ? state.expenses.find((entry) => entry.id === editingId) : null;
  const targetHouseholdMonth = state?.months.find((entry) => entry.key === targetMonth);
  const item = {
    id: (wasEditing ? editingId : null) || expenseDraft?.id || (queue && globalThis.crypto?.randomUUID ? `expense_${crypto.randomUUID()}` : uid("expense")), paymentDate, targetMonth,
    payerId: data.get("payerId"), amount: fromMobileSheet || offline ? Math.round(parsedAmount) : parsedAmount,
    categoryId: data.get("categoryId"), description: String(data.get("description") || "").trim(),
    memo: String(data.get("memo") || "").trim(), expenseType: data.get("expenseType"),
    includeInSettlement: data.get("expenseType") === "shared" && (old?.expenseType !== "shared" || old.includeInSettlement !== false),
    recurringExpenseId: old?.targetMonth === targetMonth ? old.recurringExpenseId ?? null : null,
    createdAt: old?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(), deletedAt: null
  };
  if (old && old.targetMonth === targetMonth && old.householdMonthId) item.householdMonthId = old.householdMonthId;
  else if (targetHouseholdMonth) item.householdMonthId = targetHouseholdMonth.id;
  const currency = String(data.get("currency") || "JPY");
  if (currency !== "JPY" && isCurrency(currency)) {
    // 外貨：金額欄は外貨。レートか円の金額があれば円にし、なければ「円換算待ち」（0円）で保存する
    const rate = parseNumericInput(data.get("exchangeRate"));
    const yenValue = parseNumericInput(data.get("yenAmount"));
    item.currency = currency;
    item.foreignAmount = parsedAmount;
    if (Number.isFinite(yenValue) && yenValue !== 0 && Number.isFinite(parsedAmount) && parsedAmount !== 0) {
      if (Math.sign(yenValue) !== Math.sign(parsedAmount)) {
        return showExpenseError(form, "外貨と円の金額は符号をそろえてください", "yenAmount");
      }
      item.amount = Math.round(yenValue);
      const exactRate = yenValue / parsedAmount;
      if (!Number.isFinite(exactRate)) return showExpenseError(form, "外貨と円の金額から有効なレートを計算できません", "yenAmount");
      item.exchangeRate = Number(exactRate.toFixed(4)) || exactRate;
    } else if (Number.isFinite(rate) && rate > 0) {
      item.exchangeRate = rate;
      item.amount = Number.isFinite(parsedAmount) ? Math.round(parsedAmount * rate) : NaN;
    } else {
      item.exchangeRate = null;
      item.amount = Number.isFinite(parsedAmount) ? 0 : NaN;
    }
    // 概算レートのままなら印を付ける。自分で入れたレートだけ、次回用に覚える（ふたりで共有）
    const estimatedEntry = form.querySelector?.("[name=exchangeRate]")?.dataset?.estimated === "1";
    item.rateEstimated = Boolean(item.exchangeRate) && estimatedEntry;
  }
  if (expenseDraft) {
    item.createdAt = expenseDraft.createdAt;
    if (JSON.stringify({ ...item, updatedAt: "" }) === JSON.stringify({ ...expenseDraft, updatedAt: "" })) item.updatedAt = expenseDraft.updatedAt;
  }
  const errors = validateExpense(item);
  if (item.currency && Number.isFinite(item.amount) && !Number.isSafeInteger(item.amount)) {
    errors.push("円換算後の金額が入力できる範囲を超えています");
  }
  if (item.targetMonth && !monthKeyPattern.test(item.targetMonth)) errors.push("対象年月を確認してください");
  if (!offline && item.targetMonth && !targetHouseholdMonth) errors.push("対象年月の家計簿を先に開始してください");
  const targetMismatch = !offline && targetHouseholdMonth && item.targetMonth !== displayedMonth();
  if (errors.length) {
    showExpenseError(form, errors.join(" / "),
      !Number.isFinite(item.amount) || item.amount === 0 ? "amount" : !item.categoryId ? "categoryId" : !item.paymentDate ? "paymentDate" : !item.targetMonth || !monthKeyPattern.test(item.targetMonth) || (!offline && !targetHouseholdMonth) ? "targetMonth" : null);
    return;
  }
  if (targetMismatch && !(await ask("このまま保存しますか？", { description: `対象年月が開いている月（${monthLabel(displayedMonth())}）と異なります。`, okLabel: "保存する" }))) return;
  const duplicate = duplicateOf(item, [...(state?.expenses || []), ...(queue ? unsentExpenses() : [])]);
  if (duplicate && !(await ask("同じ支出がすでにあります", { description: "同じ日・同じ金額・同じ内容の支出があります。重複して登録しますか？", okLabel: "登録する" }))) return;
  const continueEntry = data.get("continue") === "on";
  let queued = false;
  if (queue) {
    try {
      window.localStorage.setItem(`${EXPENSE_OUTBOX_PREFIX}${item.id}`, JSON.stringify(item));
      queued = true;
    } catch { /* 端末に保存できないブラウザでは、通信できる場合は従来どおり保存する */ }
  }
  if (!queued && offline) {
    showExpenseError(form, "端末に保存できませんでした。入力内容は残っています。");
    return false;
  }
  if (queued) {
    writeLocal(LAST_OFFLINE_PAYER_KEY, item.payerId);
    formDirty = false;
    toast("支出を端末に保存しました");
    sendUnsentExpenses();
  } else {
    if (item.exchangeRate && !item.rateEstimated) state.settings.lastExchangeRates = { ...state.settings.lastExchangeRates, [currency]: item.exchangeRate };
    expenseDraft = { ...item };
    const existingIndex = state.expenses.findIndex((old) => old.id === item.id);
    if (existingIndex >= 0) state.expenses[existingIndex] = item;
    else state.expenses.push(item);
    state.settings.lastPayerId = item.payerId;
    const saved = await commit(wasEditing ? "変更を保存しました" : "支出を登録しました（バックアップ済み）", wasEditing ? null : "expense-created", false);
    if (!saved) {
      showExpenseError(form, `保存を確認できませんでした：${lastSaveError || "通信エラー"}。入力内容は残っています。通信が戻ったら、もう一度「${wasEditing ? "変更を保存" : "保存する"}」を押してください。`);
      return false;
    }
  }
  writeLocal(LAST_CURRENCY_KEY, isCurrency(currency) ? currency : "JPY");
  expenseCalendarAwayAt = null;
  expenseDraft = null;
  editingId = null;
  if (fromMobileSheet) {
    if (!continueEntry && item.targetMonth && item.targetMonth !== displayedMonth()) selectDisplayedMonth(item.targetMonth);
    selectedExpenseDate = item.paymentDate;
    expenseContinueEntry = continueEntry;
    mobileExpenseSheetOpen = continueEntry;
    expenseSheetDirty = false;
    view = "expenses";
    render();
    if (continueEntry) setTimeout(() => document.querySelector('#expense-form input[name="amount"]')?.focus(), 0);
    else setTimeout(() => document.querySelector(".selected-day-card")?.scrollIntoView?.({ block: "start", behavior: "smooth" }), 0);
    return true;
  }
  view = continueEntry ? (offline ? "offline-expense" : "add") : "expenses";
  if (offline) saveLastView("expenses");
  render();
  return true;
}

function showExpenseError(form, message, fieldName = null) {
  const error = form.querySelector("#form-error");
  error.textContent = message;
  const field = fieldName ? form.querySelector(`[name="${fieldName}"]`) : error;
  if (fieldName) {
    field.closest("details")?.setAttribute("open", "");
    field.setAttribute("aria-invalid", "true");
    field.focus();
  }
  field.scrollIntoView?.({ block: "center", behavior: "smooth" });
}

function applyExpenseFilters() {
  filters = {
    ...filters, keyword: document.querySelector("#filter-keyword")?.value,
    payerId: document.querySelector("#filter-payer")?.value,
    categoryId: document.querySelector("#filter-category")?.value,
    type: document.querySelector("#filter-type")?.value
  };
  render();
}

function submitExpenseSearch() {
  applyExpenseFilters();
  document.querySelector(".mobile-search-results")?.scrollIntoView?.({ block: "start", behavior: "smooth" });
}

function updateExpenseViewport() {
  const viewport = window.visualViewport;
  if (!viewport || viewport.scale !== 1) return;
  document.documentElement?.style.setProperty("--expense-viewport-height", `${viewport.height}px`);
  document.documentElement?.style.setProperty("--expense-viewport-top", `${viewport.offsetTop}px`);
  keepExpenseFieldVisible();
}

function finishSheetAmount(done = false) {
  const input = document.querySelector("#sheet-amount");
  if (!input) return;
  const amount = parseNumericInput(input.value);
  if (!Number.isFinite(amount)) {
    showExpenseError(input.form, "金額の計算式を確認してください", "amount");
    return;
  }
  normalizeMoneyField(input, true);
  if (done) {
    document.activeElement?.blur?.();
    input.blur();
    document.querySelector(".expense-sheet-modal")?.classList.remove("money-keyboard-open");
  } else input.focus();
}

function keepExpenseFieldVisible() {
  const field = document.activeElement;
  const sheet = field?.closest?.(".modal-panel") || document.querySelector(".expense-sheet");
  if (!field || !sheet?.contains?.(field) || !field.matches?.("input, select, textarea")) return;
  const footerHeight = sheet.querySelector(".expense-sheet-actions")?.getBoundingClientRect().height || 0;
  const bottom = sheet.getBoundingClientRect().bottom - footerHeight - 12;
  const fieldBottom = field.getBoundingClientRect().bottom;
  if (fieldBottom > bottom) sheet.scrollTop += fieldBottom - bottom;
}

function addRecurringToCurrentMonth(recurring) {
  const month = currentMonth();
  if (!month || expenses().some((item) => item.recurringExpenseId === recurring.id)) return false;
  const [year, monthNumber] = displayedMonth().split("-").map(Number);
  const lastDay = new Date(year, monthNumber, 0).getDate();
  const day = Math.min(Number(recurring.dayOfMonth), lastDay);
  state.expenses.push({
    id: uid("expense"), householdMonthId: month.id,
    paymentDate: `${displayedMonth()}-${String(day).padStart(2, "0")}`,
    targetMonth: displayedMonth(), payerId: recurring.payerId, amount: recurring.amount,
    categoryId: recurring.categoryId, description: recurring.name, memo: "固定費テンプレートから追加",
    expenseType: recurring.expenseType, includeInSettlement: recurring.expenseType === "shared",
    recurringExpenseId: recurring.id, createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), deletedAt: null
  });
  return true;
}

document.addEventListener("click", async (event) => {
  const target = event.target.closest("button, [data-view], [data-start-month], [data-export]");
  if (!target) return;
  if (target.dataset.retryLoad !== undefined) return window.location.reload();
  if (target.dataset.reconnectState !== undefined) return loadSharedState();
  if (target.dataset.currencyToggle !== undefined) {
    const picker = target.closest("form")?.querySelector(".currency-picker");
    if (picker) {
      const open = picker.hasAttribute("hidden");
      picker.toggleAttribute("hidden", !open);
      target.setAttribute("aria-expanded", String(open));
    }
    return;
  }
  if (target.dataset.pickCurrency) return setFormCurrency(target.closest("form"), target.dataset.pickCurrency);
  if (target.dataset.convertCurrency) return convertPending(target.dataset.convertCurrency, target.closest(".pending-inline")?.querySelector("input")?.value);
  const opensOfflineExpense = target.dataset.view === "offline-expense" && offlineExpenseAvailable();
  if (!state && target.dataset.view && !NAV_VIEWS.includes(target.dataset.view) && !opensOfflineExpense) return toast(stateLoadFailed ? "家計簿につながると開けます" : "家計簿を読み込み中です");
  if (saving || backupBusy) return toast("保存中です");
  const leavesForm = ["view", "monthShift", "currentMonth", "monthPicker", "cancelEdit", "closeAsset", "closeOtherIncome", "closeRecurring"]
    .some((key) => target.dataset[key] !== undefined);
  if (leavesForm && salarySaveTimer) {
    clearTimeout(salarySaveTimer);
    salarySaveTimer = null;
    const pendingSalaryForm = document.querySelector?.("#salary-form");
    if (pendingSalaryForm) await saveSalary(pendingSalaryForm, false);
  }
  if (leavesForm && formDirty && !mobileExpenseSheetOpen) {
    if (!(await ask("入力中の内容を破棄しますか？", DISCARD))) return;
    formDirty = false;
  }
  if (target.dataset.applyExpenseSearch !== undefined) return submitExpenseSearch();
  if (target.dataset.moneyOperator) {
    const input = document.querySelector("#sheet-amount");
    input.focus();
    input.setRangeText(target.dataset.moneyOperator, input.selectionStart, input.selectionEnd, "end");
    formDirty = true;
    expenseSheetDirty = true;
    return;
  }
  if (target.dataset.moneyAction) return finishSheetAmount(target.dataset.moneyAction === "done");
  if (target.dataset.expenseSort) {
    const field = target.dataset.expenseSort;
    if (field !== "date" && field !== "amount") return;
    expenseSort = expenseSort === `${field}-asc` ? `${field}-desc` : `${field}-asc`;
    return render();
  }
  if (target.dataset.trendPeriod) {
    const nextTrendPeriod = Number(target.dataset.trendPeriod);
    if (!TREND_PERIODS.includes(nextTrendPeriod)) return;
    trendPeriod = nextTrendPeriod;
    writeTrendPeriod(trendPeriod);
    return render();
  }
  if (target.dataset.keepExpenseSheet !== undefined) return document.querySelector("[data-expense-discard-dialog]")?.close();
  if (target.dataset.discardExpenseSheet !== undefined) return closeExpenseSheet(true);
  if (target.dataset.closeExpenseSheet !== undefined) return closeExpenseSheet();
  if (target.dataset.expenseCategory) {
    const form = document.querySelector("#expense-form[data-expense-sheet]");
    const select = form.querySelector('[name="categoryId"]');
    select.value = target.dataset.expenseCategory;
    select.removeAttribute("aria-invalid");
    form.querySelector("#form-error").textContent = "";
    form.querySelectorAll("[data-expense-category]").forEach((button) => button.setAttribute("aria-pressed", String(button === target)));
    expenseSheetDirty = formDirty = true;
    return;
  }
  if (target.dataset.calendarMode) {
    if (!["details", "input"].includes(target.dataset.calendarMode)) return;
    expenseCalendarMode = target.dataset.calendarMode;
    render();
    document.querySelector(`[data-calendar-mode="${expenseCalendarMode}"]`)?.focus?.({ preventScroll: true });
    return;
  }
  if (target.dataset.expenseDate) {
    if (expenseCalendarMode === "input") return openExpenseSheet(target.dataset.expenseDate, null, target);
    selectedExpenseDate = target.dataset.expenseDate;
    render();
    document.querySelector(`[data-expense-date="${selectedExpenseDate}"]`)?.focus?.({ preventScroll: true });
    document.querySelector(".selected-day-card")?.scrollIntoView?.({ block: "start", behavior: "smooth" });
    return;
  }
  if (target.dataset.mobileEdit) {
    const item = state.expenses.find((expense) => expense.id === target.dataset.mobileEdit);
    if (!item) return;
    selectDisplayedMonth(item.targetMonth);
    return openExpenseSheet(item.paymentDate, item.id, target);
  }
  if (target.dataset.view) {
    if (mobileExpenseSheetOpen && expenseSheetDirty && !(await ask("入力中の内容を破棄しますか？", DISCARD))) return;
    mobileExpenseSheetOpen = false;
    expenseSheetDirty = false;
    formDirty = false;
    expenseSheetReturnElement = null;
    expenseDraft = null;
    if (target.dataset.view === "expenses" && view !== "expenses") resumeExpenseCalendar();
    return navigate(target.dataset.view);
  }
  if (target.dataset.toggleExpenseSearch !== undefined) {
    expenseSearchOpen = !expenseSearchOpen;
    if (!expenseSearchOpen) filters = {};
    return render();
  }
  if (target.dataset.monthShift) {
    selectDisplayedMonth(shiftMonth(displayedMonth(), Number(target.dataset.monthShift)));
    return render();
  }
  if (target.dataset.currentMonth !== undefined) {
    const currentMonthKey = today().slice(0, 7);
    if (displayedMonth() === currentMonthKey) return;
    selectDisplayedMonth(currentMonthKey);
    selectedExpenseDate = today();
    return render();
  }
  if (target.dataset.monthPicker !== undefined) return openMonthPicker();
  if (target.dataset.closeMonthPicker !== undefined) {
    monthPickerOpen = false;
    return render();
  }
  if (target.dataset.startMonth) {
    const mode = target.dataset.startMonth;
    createMonth(state, displayedMonth(), mode !== "new");
    if (mode === "template") {
      const count = state.recurringExpenses
        .filter((item) => item.isActive !== false)
        .reduce((total, item) => total + (addRecurringToCurrentMonth(item) ? 1 : 0), 0);
      return commit(`${monthLabel(displayedMonth())}を開始し、固定費を${count}件追加しました`);
    }
    return commit("新しい月の家計簿を開始しました");
  }
  if (target.dataset.edit) { editingId = target.dataset.edit; return navigate("add"); }
  if (target.dataset.delete) {
    if (!(await ask("この支出を削除しますか？", { description: "削除した支出は精算と集計に含まれなくなります。", okLabel: "削除する", danger: true }))) return;
    const item = state.expenses.find((expense) => expense.id === target.dataset.delete);
    if (!item) return;
    item.deletedAt = new Date().toISOString();
    return commit("支出を削除しました");
  }
  if (target.dataset.historyTab) {
    historyTab = target.dataset.historyTab;
    render();
    if (historyTab === "changes") loadChanges();
    return;
  }
  if (target.dataset.loadMoreChanges !== undefined) return loadChanges(true);
  if (target.dataset.openMonth) { selectDisplayedMonth(target.dataset.openMonth); return navigate("expenses"); }
  if (target.dataset.cancelEdit !== undefined) { editingId = null; return navigate(returnFromAddView); }
  if (target.dataset.toggleCategory) {
    const item = category(target.dataset.toggleCategory); item.isActive = !item.isActive; item.updatedAt = new Date().toISOString();
    return commit("カテゴリ設定を変更しました");
  }
  if (target.dataset.addCategory !== undefined) {
    const name = prompt("新しいカテゴリ名");
    if (name?.trim()) { state.categories.push({ id: uid("category"), name: name.trim(), displayOrder: state.categories.length + 1, isActive: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); commit("カテゴリを追加しました"); }
    return;
  }
  if (target.dataset.addRecurring !== undefined) {
    editingRecurringId = null;
    recurringModalOpen = true;
    return render();
  }
  if (target.dataset.editRecurring) {
    editingRecurringId = target.dataset.editRecurring;
    recurringModalOpen = true;
    return render();
  }
  if (target.dataset.closeRecurring !== undefined) {
    editingRecurringId = null;
    recurringModalOpen = false;
    return render();
  }
  if (target.dataset.applyRecurring) {
    const recurring = state.recurringExpenses.find((item) => item.id === target.dataset.applyRecurring);
    if (!addRecurringToCurrentMonth(recurring)) return toast(currentMonth() ? "この月にはすでに追加済みです" : "先にこの月の家計簿を開始してください");
    return commit("この月の支出に追加しました");
  }
  if (target.dataset.applyAllRecurring !== undefined) {
    if (!currentMonth()) return toast("先にこの月の家計簿を開始してください");
    const count = state.recurringExpenses.filter((item) => item.isActive !== false)
      .reduce((total, item) => total + (addRecurringToCurrentMonth(item) ? 1 : 0), 0);
    return commit(count ? `${count}件の固定費を追加しました` : "この月の固定費はすべて追加済みです");
  }
  if (target.dataset.removeRecurring) {
    if (!(await ask("この固定費テンプレートを削除しますか？", { description: "登録済みの支出はそのまま残ります。", okLabel: "削除する", danger: true }))) return;
    state.recurringExpenses = state.recurringExpenses.filter((item) => item.id !== target.dataset.removeRecurring);
    return commit("固定費テンプレートを削除しました");
  }
  if (target.dataset.addOtherIncome !== undefined) {
    editingOtherIncomeId = null;
    otherIncomeModalOpen = true;
    render();
    return setTimeout(() => document.querySelector('#other-income-form input[name="name"]')?.focus(), 0);
  }
  if (target.dataset.closeOtherIncome !== undefined) {
    editingOtherIncomeId = null;
    otherIncomeModalOpen = false;
    return render();
  }
  if (target.dataset.editOtherIncome) {
    editingOtherIncomeId = target.dataset.editOtherIncome;
    otherIncomeModalOpen = true;
    return render();
  }
  if (target.dataset.deleteOtherIncome) {
    if (!(await ask("この収入を削除しますか？", { okLabel: "削除する", danger: true }))) return;
    state.otherIncomes = state.otherIncomes.filter((item) => item.id !== target.dataset.deleteOtherIncome);
    return commit("その他の収入を削除しました");
  }
  if (target.dataset.addAsset !== undefined) {
    editingAssetId = null;
    assetModalOpen = true;
    return render();
  }
  if (target.dataset.editAsset) {
    editingAssetId = target.dataset.editAsset;
    assetModalOpen = true;
    return render();
  }
  if (target.dataset.closeAsset !== undefined) {
    editingAssetId = null;
    assetModalOpen = false;
    return render();
  }
  if (target.dataset.deleteAsset) {
    if (!(await ask("この資産を削除しますか？", { description: "過去の更新履歴は保持されます。", okLabel: "削除する", danger: true }))) return;
    const account = state.assetAccounts.find((item) => item.id === target.dataset.deleteAsset);
    const now = new Date().toISOString();
    account.deletedAt = now;
    const assetTotals = calculateAssetTotals(state.assetAccounts);
    state.assetSnapshots.push({
      id: uid("snapshot"), accountId: account.id, balance: 0,
      totalBalance: assetTotals.total, typeBalances: assetTotals.byType,
      recordedDate: today(), recordedAt: now, createdAt: now, updatedAt: now,
      action: "deleted"
    });
    return commit("資産を削除しました");
  }
  if (target.dataset.createBackup !== undefined) {
    if (backupBusy) return;
    backupBusy = true;
    render();
    try {
      const result = await createManualBackup();
      storageInfo = { ...storageInfo, ...result.storage };
      await refreshBackups();
      toast("バックアップを作成しました");
    } catch (error) { toast(`バックアップを作成できませんでした：${error.message}`); }
    finally { backupBusy = false; render(); }
    return;
  }
  if (target.dataset.openBackups !== undefined) {
    try { await refreshBackups(); backupBrowserOpen = true; render(); }
    catch (error) { toast(`バックアップ一覧を取得できませんでした：${error.message}`); }
    return;
  }
  if (target.dataset.selectBackup) {
    restoreCandidate = backupList.find((item) => item.fileName === target.dataset.selectBackup) || null;
    return render();
  }
  if (target.dataset.cancelRestore !== undefined) { restoreCandidate = null; return render(); }
  if (target.dataset.confirmRestore !== undefined && restoreCandidate) {
    if (backupBusy) return;
    backupBusy = true;
    render();
    try {
      await restoreBackup(restoreCandidate.fileName);
      const loaded = await loadState();
      state = loaded.state; storageInfo = loaded.storage; lastSavedState = cloneState(state);
      await refreshBackups();
      restoreCandidate = null;
      toast("バックアップを復元しました");
    } catch (error) { toast(`復元できませんでした：${error.message}`); }
    finally { backupBusy = false; render(); }
    return;
  }
  if (target.dataset.export !== undefined) {
    const link = document.createElement("a"); link.href = "/api/backup"; link.download = ""; link.click();
  }
});

function normalizeMoneyField(target, calculate = false) {
  if (!target.matches?.("[data-money-input]")) return;
  const oldValue = String(target.value ?? "");
  const caret = !calculate && typeof document !== "undefined" && document.activeElement === target
    && typeof target.selectionStart === "number" && target.selectionStart === target.selectionEnd
    ? target.selectionStart : null;
  const charsBefore = caret === null ? null : normalizeNumericInput(oldValue.slice(0, caret)).replaceAll(",", "").length;
  let normalized = normalizeNumericInput(oldValue);
  const amount = parseNumericInput(normalized);
  if (calculate && normalized && Number.isFinite(amount)) normalized = String(target.matches("[data-money-rounded]") ? Math.round(amount) : amount);
  if (target.matches("[data-money-grouped]") && /^[+-]?\d+$/.test(normalized.replaceAll(",", "")) && Number.isFinite(amount)) {
    normalized = amount.toLocaleString("ja-JP");
  }
  if (oldValue !== normalized) {
    target.value = normalized;
    if (charsBefore !== null && typeof target.setSelectionRange === "function") {
      let seen = 0;
      let nextCaret = 0;
      while (nextCaret < normalized.length && seen < charsBefore) {
        if (normalized[nextCaret] !== ",") seen += 1;
        nextCaret += 1;
      }
      target.setSelectionRange(nextCaret, nextCaret);
    }
  }
}

document.addEventListener("input", (event) => {
  event.target.removeAttribute?.("aria-invalid");
  if (event.target.matches?.("[data-foreign-field], #expense-form [name=amount]")) updateForeignLine(event.target.closest("form"), event.target);
  event.target.closest?.("#expense-form")?.querySelector("#form-error")?.replaceChildren();
  if (!event.isComposing) normalizeMoneyField(event.target);
  const salaryForm = event.target.closest?.("#salary-form");
  if (event.target.closest?.("form") && !salaryForm) formDirty = true;
  if (event.target.closest?.("#expense-form[data-expense-sheet]")) expenseSheetDirty = true;
  if (salaryForm) {
    updateSalarySummary(salaryForm);
    scheduleSalarySave(salaryForm);
  }
});

document.addEventListener("compositionend", (event) => {
  normalizeMoneyField(event.target);
  const salaryForm = event.target.closest?.("#salary-form");
  if (event.target.closest?.("form") && !salaryForm) formDirty = true;
  if (event.target.closest?.("#expense-form[data-expense-sheet]")) expenseSheetDirty = true;
  if (salaryForm) {
    updateSalarySummary(salaryForm);
    scheduleSalarySave(salaryForm);
  }
});

function updateSalarySummary(form) {
  const targetMonth = form.dataset?.targetMonth || displayedMonth();
  const data = new FormData(form);
  const salaryTotal = activeMembers().reduce((sum, item) =>
    sum + (parseNumericInput(data.get(`salary_${item.id}`) || 0) || 0)
      + (parseNumericInput(data.get(`bonus_${item.id}`) || 0) || 0), 0);
  const incomeTotal = salaryTotal + state.otherIncomes
    .filter((item) => item.targetMonth === targetMonth)
    .reduce((sum, item) => sum + item.amount, 0);
  const expenseTotal = activeExpenses(state, targetMonth).reduce((sum, item) => sum + item.amount, 0);
  const balance = incomeTotal - expenseTotal;
  const total = document.querySelector("[data-salary-total]");
  const balanceElement = document.querySelector("[data-salary-balance]");
  const caption = document.querySelector("[data-salary-balance-caption]");
  if (total) total.textContent = salaryMoney(incomeTotal);
  if (balanceElement) {
    balanceElement.textContent = salaryMoney(balance);
    balanceElement.classList?.toggle?.("negative", balance < 0);
  }
  if (caption) caption.textContent = `収入 ${salaryMoney(incomeTotal)} − 支出 ${salaryMoney(expenseTotal)}`;
}

function saveSalary(form, shouldRender = true) {
  if (saving) return scheduleSalarySave(form);
  const targetMonth = form.dataset?.targetMonth || displayedMonth();
  const data = new FormData(form);
  const invalid = activeMembers().some((item) => {
    const salaryAmount = parseNumericInput(data.get(`salary_${item.id}`) || 0);
    const bonusAmount = parseNumericInput(data.get(`bonus_${item.id}`) || 0);
    return !Number.isFinite(salaryAmount) || salaryAmount < 0
      || !Number.isFinite(bonusAmount) || bonusAmount < 0;
  });
  if (invalid) {
    form.querySelector("#salary-error").textContent = "給与と賞与は0円以上で入力してください";
    return false;
  }
  form.querySelector("#salary-error").textContent = "";
  const now = new Date().toISOString();
  activeMembers().forEach((item) => {
    const amount = parseNumericInput(data.get(`salary_${item.id}`) || 0);
    const bonusAmount = parseNumericInput(data.get(`bonus_${item.id}`) || 0);
    const existing = state.salaries.find((salary) =>
      salary.targetMonth === targetMonth && salary.memberId === item.id
    );
    if (existing) Object.assign(existing, { amount, bonusAmount, updatedAt: now });
    else state.salaries.push({
      id: uid("salary"), targetMonth, memberId: item.id, amount, bonusAmount,
      createdAt: now, updatedAt: now
    });
  });
  return commit(shouldRender ? "給与を保存しました" : "", null, shouldRender);
}

function scheduleSalarySave(form) {
  clearTimeout(salarySaveTimer);
  salarySaveTimer = setTimeout(() => {
    salarySaveTimer = null;
    if (document.body.contains(form)) saveSalary(form, false);
  }, 300);
}

document.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (saving) return toast("保存中です");
  const form = event.target;
  if (form.id === "expense-form") {
    const button = form.querySelector('button[type="submit"]');
    const idleLabel = button.textContent;
    button.disabled = true;
    button.textContent = "保存中…";
    try { await saveExpense(form); }
    finally { if (document.body.contains(button)) { button.disabled = false; button.textContent = idleLabel; } }
  }
  if (form.id === "expense-currency-settings") {
    const selected = new Set(new FormData(form).getAll("currency"));
    state.settings.visibleExpenseCurrencies = CURRENCIES.map(([code]) => code)
      .filter((code) => code !== "JPY" && selected.has(code));
    return commit("表示する通貨を保存しました");
  }
  if (form.id === "member-settings") {
    const data = new FormData(form);
    const updates = activeMembers().map((item) => ({
      item,
      name: String(data.get(`name_${item.id}`) ?? "").trim(),
      share: Number(data.get(`share_${item.id}`))
    }));
    const sum = updates.reduce((total, { share }) => total + share, 0);
    if (updates.some(({ name, share }) => !name || share < 0) || !Number.isFinite(sum) || sum <= 0) {
      return toast("名前を入力し、少なくとも1人の負担割合を0より大きくしてください");
    }
    for (const { item, name, share } of updates) Object.assign(item, { name, shortName: name.slice(0, 2), share });
    const month = currentMonth();
    if (month) {
      month.shares = Object.fromEntries(activeMembers().map((item) => [item.id, item.share]));
      month.updatedAt = new Date().toISOString();
    }
    commit("メンバー設定を保存しました");
  }
  if (form.id === "other-income-form") {
    const data = new FormData(form);
    const name = String(data.get("name") || "").trim();
    const memberId = String(data.get("memberId") || "");
    const amount = parseNumericInput(data.get("amount"));
    if (!name || !Number.isFinite(amount) || amount <= 0 || !member(memberId)) {
      form.querySelector("#other-income-error").textContent = "名称、受け取った人、1円以上の金額を入力してください";
      return;
    }
    const now = form.dataset.draftTimestamp ||= new Date().toISOString();
    const existing = editingOtherIncomeId && state.otherIncomes.find((item) => item.id === editingOtherIncomeId);
    if (existing) Object.assign(existing, { name, amount, memberId, updatedAt: now });
    else state.otherIncomes.push({ id: form.dataset.draftId ||= uid("income"), targetMonth: displayedMonth(), memberId, name, amount, createdAt: now, updatedAt: now });
    if (!await commit(existing ? "その他の収入を変更しました" : "その他の収入を追加しました", null, false)) {
      form.querySelector("#other-income-error").textContent = "保存できませんでした。入力内容は残っています。通信を確認して再度保存してください。";
      return;
    }
    editingOtherIncomeId = null;
    otherIncomeModalOpen = false;
    render();
  }
  if (form.id === "recurring-form") {
    const data = new FormData(form);
    const name = String(data.get("name") || "").trim();
    const amount = parseNumericInput(data.get("amount"));
    const dayOfMonth = Number(data.get("dayOfMonth"));
    const payerId = String(data.get("payerId") || "");
    const categoryId = String(data.get("categoryId") || "");
    const expenseType = String(data.get("expenseType") || "");
    if (!name || !Number.isFinite(amount) || amount <= 0 || dayOfMonth < 1 || dayOfMonth > 31
      || !member(payerId) || !category(categoryId) || !["shared", "personal"].includes(expenseType)) {
      form.querySelector("#recurring-error").textContent = "すべての項目を正しく入力してください";
      return;
    }
    const now = form.dataset.draftTimestamp ||= new Date().toISOString();
    const existing = editingRecurringId
      ? state.recurringExpenses.find((item) => item.id === editingRecurringId)
      : null;
    if (existing) {
      Object.assign(existing, { name, amount, dayOfMonth, payerId, categoryId, expenseType, updatedAt: now });
    } else {
      state.recurringExpenses.push({
        id: form.dataset.draftId ||= uid("recurring"), name, amount, dayOfMonth, payerId, categoryId, expenseType,
        isActive: true, createdAt: now, updatedAt: now
      });
    }
    if (!await commit(existing ? "固定費テンプレートを更新しました" : "固定費テンプレートを追加しました", null, false)) {
      form.querySelector("#recurring-error").textContent = "保存できませんでした。入力内容は残っています。通信を確認して再度保存してください。";
      return;
    }
    recurringModalOpen = false;
    editingRecurringId = null;
    render();
  }
  if (form.id === "asset-form") {
    const wasEditing = Boolean(editingAssetId);
    const data = new FormData(form);
    const name = String(data.get("name") || "").trim();
    const memberId = String(data.get("memberId") || "");
    const type = String(data.get("type") || "");
    const balance = parseNumericInput(data.get("balance"));
    const asOfDate = String(data.get("asOfDate") || "");
    const memo = String(data.get("memo") || "").trim();
    if (!name || !member(memberId) || !ASSET_TYPES.includes(type) || !Number.isFinite(balance) || balance < 0 || !asOfDate) {
      form.querySelector("#asset-error").textContent = "所有者、資産名、種類、評価日、0円以上の残高を入力してください";
      return;
    }
    const now = form.dataset.draftTimestamp ||= new Date().toISOString();
    let account = editingAssetId
      ? state.assetAccounts.find((item) => item.id === editingAssetId)
      : null;
    if (account) {
      Object.assign(account, { name, memberId, type, balance, asOfDate, memo, updatedAt: now });
    } else {
      account = { id: form.dataset.draftId ||= uid("asset"), name, memberId, type, balance, asOfDate, memo, createdAt: now, updatedAt: now, deletedAt: null };
      state.assetAccounts.push(account);
    }
    const assetTotals = calculateAssetTotals(state.assetAccounts);
    state.assetSnapshots.push({
      id: form.dataset.snapshotId ||= uid("snapshot"), accountId: account.id, balance, totalBalance: assetTotals.total,
      typeBalances: assetTotals.byType,
      recordedDate: asOfDate, recordedAt: now, createdAt: now, updatedAt: now
    });
    const saved = await commit(wasEditing ? "資産残高を保存しました" : "資産を追加しました（バックアップ済み）", wasEditing ? null : "asset-created", false);
    if (!saved) {
      form.querySelector("#asset-error").textContent = "保存できませんでした。入力内容は残っています。通信を確認して再度保存してください。";
      return;
    }
    assetModalOpen = false;
    editingAssetId = null;
    render();
  }
});

document.addEventListener("change", async (event) => {
  const target = event.target;
  if (target.id !== "sheet-amount") normalizeMoneyField(target, true);
  target.removeAttribute?.("aria-invalid");
  target.closest?.("#expense-form")?.querySelector("#form-error")?.replaceChildren();
  if (target.name === "categoryId" && mobileExpenseSheetOpen) {
    target.form.querySelectorAll("[data-expense-category]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.expenseCategory === target.value)));
  }
  if (target.name === "paymentDate" && mobileExpenseSheetOpen && /^\d{4}-\d{2}-\d{2}$/.test(target.value)) {
    const form = target.form;
    const heading = document.querySelector?.("#expense-sheet-title");
    if (heading) heading.textContent = expenseDateLabel(target.value);
    const monthInput = form?.querySelector?.('[name="targetMonth"]');
    const previousDate = form?.dataset?.paymentDate || "";
    if (monthInput && (!monthInput.value || monthInput.value === previousDate.slice(0, 7))) {
      monthInput.value = target.value.slice(0, 7);
    }
    if (form?.dataset) form.dataset.paymentDate = target.value;
  }
  const salaryForm = target.closest?.("#salary-form");
  if (target.closest?.("form") && !salaryForm) formDirty = true;
  if (target.closest?.("#expense-form[data-expense-sheet]")) expenseSheetDirty = true;
  if (target.id === "month-picker-select") {
    monthPickerOpen = false;
    selectDisplayedMonth(target.value);
    return render();
  }
  if (salaryForm) {
    clearTimeout(salarySaveTimer);
    salarySaveTimer = null;
    return saveSalary(salaryForm);
  }
  if (saving) return toast("保存中です");
  if (target.id.startsWith("filter-")) {
    return applyExpenseFilters();
  }
  if (target.id === "rounding") { state.settings.rounding = target.value; return commit("端数処理を変更しました"); }
  if (target.id === "import-file" && target.files[0]) {
    const file = target.files[0];
    const version = storageInfo.updatedAt;
    if (!(await ask("バックアップから復元しますか？", { description: "現在のデータがバックアップの内容で置き換わります。", okLabel: "復元する", danger: true }))) return;
    try {
      const imported = importState(await file.text());
      if (saving || backupBusy || version !== storageInfo.updatedAt) return toast("データが更新されました。最新の内容を確認してから復元してください");
      state = imported;
      await commit("バックアップを復元しました", "json-restored");
    }
    catch (error) { toast(error.message); }
    finally { target.value = ""; }
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && event.target.id === "filter-keyword") {
    event.preventDefault();
    if (saving) return toast("保存中です");
    return submitExpenseSearch();
  }
  if (!mobileExpenseSheetOpen) return;
  if (event.key === "Enter" && event.target.name === "amount" && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    return finishSheetAmount(true);
  }
  if (event.key === "Escape") {
    if (!document.querySelector("[data-expense-discard-dialog]")?.open) closeExpenseSheet();
    return;
  }
  if (event.key !== "Tab") return;
  const form = document.querySelector("#expense-form[data-expense-sheet]");
  if (!form) return;
  const focusable = [...form.querySelectorAll("button, input, select, textarea, summary")].filter((item) => !item.disabled && item.getClientRects().length);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

document.addEventListener("pointerover", (event) => {
  if (event.pointerType === "touch") return;
  const target = event.target.closest("[data-chart-tooltip]");
  if (!target) return;
  const tooltip = document.querySelector("#chart-tooltip");
  tooltip.textContent = target.dataset.chartTooltip;
  tooltip.classList.add("show");
});

document.addEventListener("pointermove", (event) => {
  const target = event.target.closest("[data-chart-tooltip]");
  const tooltip = document.querySelector("#chart-tooltip");
  if (!target || !tooltip?.classList.contains("show")) return;
  const width = 190;
  tooltip.style.left = `${Math.min(event.clientX + 14, window.innerWidth - width - 10)}px`;
  tooltip.style.top = `${Math.max(10, event.clientY - 82)}px`;
});

document.addEventListener("pointerout", (event) => {
  if (event.pointerType === "touch") return;
  const target = event.target.closest("[data-chart-tooltip]");
  if (!target || target.contains(event.relatedTarget)) return;
  document.querySelector("#chart-tooltip")?.classList.remove("show");
});

document.addEventListener("pointerup", (event) => {
  if (event.pointerType !== "touch") return;
  const target = event.target.closest("[data-chart-tooltip]");
  const tooltip = document.querySelector("#chart-tooltip");
  if (!tooltip) return;
  if (!target) { tooltip.classList.remove("show"); return; }
  tooltip.textContent = target.dataset.chartTooltip;
  const rect = target.getBoundingClientRect();
  tooltip.style.left = `${Math.max(10, Math.min(rect.left, window.innerWidth - 200))}px`;
  tooltip.style.top = `${Math.max(10, rect.top - tooltip.getBoundingClientRect().height - 10)}px`;
  tooltip.classList.add("show");
});

document.addEventListener("focusin", (event) => {
  if (event.target.id === "sheet-amount" || event.target.closest?.(".money-keyboard-tools")) {
    document.querySelector(".expense-sheet-modal")?.classList.add("money-keyboard-open");
  }
  if (event.target.matches?.("input, select, textarea")) keepExpenseFieldVisible();
  const target = event.target.closest?.("[data-chart-tooltip]");
  if (!target) return;
  const tooltip = document.querySelector("#chart-tooltip");
  const rect = target.getBoundingClientRect();
  tooltip.textContent = target.dataset.chartTooltip;
  tooltip.style.left = `${Math.max(10, Math.min(rect.left, window.innerWidth - 200))}px`;
  tooltip.style.top = `${Math.max(10, rect.top - 92)}px`;
  tooltip.classList.add("show");
});

document.addEventListener("focusout", (event) => {
  if (event.target.id !== "sheet-amount") normalizeMoneyField(event.target, true);
  if (event.target.id === "sheet-amount" || event.target.closest?.(".money-keyboard-tools")) {
    setTimeout(() => {
      if (document.activeElement?.id !== "sheet-amount" && !document.activeElement?.closest?.(".money-keyboard-tools")) {
        document.querySelector(".expense-sheet-modal")?.classList.remove("money-keyboard-open");
      }
    }, 200);
  }
  if (event.target.closest?.("[data-chart-tooltip]")) document.querySelector("#chart-tooltip")?.classList.remove("show");
});

function refreshOnReturn() {
  if (!state && (offlineMemoOnly || offlineExpenseAvailable())) loadSharedState();
  const canRender = !localEditNeedsProtection();
  if (view === "expenses" && expenseCalendarAwayAt !== null) resumeExpenseCalendar(canRender);
  if (state && canRender) render();
  refreshSharedState(true);
  sendUnsentExpenses();
}
window.addEventListener?.("focus", refreshOnReturn);
window.addEventListener?.("pagehide", pauseExpenseCalendar);
window.addEventListener?.("pageshow", (event) => { if (event.persisted) refreshOnReturn(); });
window.addEventListener?.("online", () => {
  if (!state && (offlineMemoOnly || offlineExpenseAvailable())) loadSharedState();
  else refreshSharedState(true);
  sendUnsentExpenses();
});
window.addEventListener?.("storage", (event) => {
  if (event.key?.startsWith(EXPENSE_OUTBOX_PREFIX)) updateExpenseOutbox();
});
window.visualViewport?.addEventListener("resize", updateExpenseViewport);
window.visualViewport?.addEventListener("scroll", updateExpenseViewport);
window.addEventListener?.("scroll", () => document.querySelector?.("#chart-tooltip")?.classList?.remove("show"), { passive: true });
window.addEventListener?.("beforeunload", (event) => {
  if (!expenseSheetDirty && !formDirty && !saving && !salarySaveTimer) return;
  event.preventDefault();
  event.returnValue = "";
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pauseExpenseCalendar();
  else refreshOnReturn();
});
if (typeof setInterval === "function") setInterval(() => refreshSharedState(), SYNC_INTERVAL_MS);

const OFFLINE_MEMO_DELAY_MS = 4000;

// 家計簿のデータを読めないときも、端末に保存してあるメモだけは開けるようにする
function openOfflineMemo() {
  const memoApp = sharedMemo();
  if (state || offlineMemoOnly || !memoApp?.hasLocalData()) return false;
  offlineMemoOnly = true;
  view = "memo";
  memoApp.start();
  render();
  return true;
}

async function loadSharedState() {
  if (stateLoading) return;
  stateLoading = true;
  const slow = typeof setTimeout === "function" ? setTimeout(() => {
    stateSlow = true;
    if (!state && view !== "memo" && root.querySelector?.(".loading-state")) render();
    else if (!state && !root.querySelector?.(".sidebar")) openOfflineMemo();
  }, OFFLINE_MEMO_DELAY_MS) : null;
  try {
    const loaded = await loadState(stateLoadFailed);
    state = loaded.state;
    storageInfo = loaded.storage;
    lastSavedState = cloneState(state);
    cacheExpenseOptions();
    if (!localMonth) selectDisplayedMonth(state.selectedMonth);
    // バックアップ一覧は設定画面でしか使わないので、最初の表示を待たせない
    refreshBackups().then(() => { if (view === "settings" && !localEditNeedsProtection()) render(); }).catch(() => { /* older server: state is still usable */ });
    sharedMemo()?.start();
    stateSlow = false;
    stateLoadFailed = false;
    document.querySelector(".offline-notice")?.remove?.();
    setTimeout(convertPendingWithEstimate, 0);
    if (offlineMemoOnly) {
      offlineMemoOnly = false;
      if (!localEditNeedsProtection()) render();
      toast("接続が戻りました");
    } else if (!localEditNeedsProtection()) render();
  } catch (error) {
    const firstFailure = !stateLoadFailed;
    stateLoadFailed = true;
    if (offlineExpenseAvailable() || offlineMemoOnly) {
      if (firstFailure && !localEditNeedsProtection()) render();
      return;
    }
    if (openOfflineMemo()) return;
    root.innerHTML = `<div class="empty-state card" role="alert"><h1>家計簿を開けません</h1><p>まず、ページを再読み込みしてください。</p><button type="button" class="primary wide" data-retry-load>ページを再読み込み</button><div class="recovery-help"><strong>まだ開けないとき</strong><ol><li>iPhoneの通信を確認する</li><li>家計簿を動かすPCの電源とアプリの起動を確認する</li></ol></div><p class="muted">この画面ではデータを初期化していません。</p><details><summary>エラーの詳細</summary><p>${esc(error.message)}</p></details></div>`;
  } finally {
    if (slow !== null && typeof clearTimeout === "function") clearTimeout(slow);
    stateLoading = false;
  }
}

let shellUpdateSeen = false;
// 端末に保存した画面より新しい版がサーバーにあった
function applyShellUpdate() {
  // 使っている最中に勝手に読み込み直すと操作が消えて混乱するので、自動では再読み込みしない。
  // 新しい版は端末に保存済みなので、次に開いたときに反映される
  if (shellUpdateSeen) return;
  shellUpdateSeen = true;
  setTimeout(() => toast("新しい版を受け取りました。次に開いたときに反映されます"), 1500);
}

async function start() {
  if (typeof caches !== "undefined" && typeof fetch === "function") setTimeout(readAppVersion, 3000);
  if (typeof fetch === "function") setTimeout(loadRates, 1500);
  const memoApp = sharedMemo();
  if ((memoApp || offlineExpenseAvailable()) && !state) {
    // 家計簿のデータを待たずに、画面の枠とメモを先に出す（メモは端末に保存した内容ですぐ表示）
    view = readLastView() || view;
    if (view === "expenses") resumeExpenseCalendar();
    memoApp?.start();
    render();
  } else if (!state) root.innerHTML = `<div class="empty-state card" role="status"><h1>家計簿を読み込んでいます</h1><p>接続を確認しています…</p></div>`;
  try { window.sessionStorage?.removeItem("futari-kakeibo:boot-retry"); } catch { /* storage is optional */ }
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register("./sw.js").catch(() => { /* 保存できなくても通常どおり使える */ });
    navigator.serviceWorker.addEventListener("message", (event) => { if (event.data?.type === "shell-updated") applyShellUpdate(); });
  }
  if (typeof setInterval === "function") setInterval(() => {
    if (!state && (offlineMemoOnly || offlineExpenseAvailable()) && !document.hidden) loadSharedState();
    sendUnsentExpenses();
  }, 10000);
  sendUnsentExpenses();
  await loadSharedState();
}

start();
