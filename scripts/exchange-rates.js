// 外貨の概算レート（1通貨＝何円）。旅行中の入力で円の目安を出すためのもの。
// 公開のレートサービスから1日に数回だけ取得し、ファイルに保存する（送るのは「円を基準に」という指定だけ）。
// 取得できないときは保存済みの値、それもなければ下の目安の表を使う。
import { readFileSync, writeFileSync } from "node:fs";

const SOURCE_URL = "https://open.er-api.com/v6/latest/JPY";
const MAX_AGE_MS = 12 * 60 * 60 * 1000;
const TIMEOUT_MS = 5000;
const RETRY_DELAY_MS = 60 * 1000;
export const CURRENCY_CODES = ["USD", "EUR", "GBP", "KRW", "TWD", "CNY", "HKD", "THB", "SGD", "AUD", "CAD", "NZD", "CHF", "PHP", "VND", "IDR", "MYR"];

// 2026-11-16時点のおおよその値（取得できないときの目安）
export const BUILTIN_RATES = {
  USD: 159.8, EUR: 176.2, GBP: 211.2, KRW: 0.1196, TWD: 4.859, CNY: 23.94, HKD: 20.37, THB: 4.716, SGD: 124.1,
  AUD: 108.3, CAD: 112, NZD: 88.32, CHF: 190.4, PHP: 2.503, VND: 0.006215, IDR: 0.008782, MYR: 39.1
};
const BUILTIN = { rates: BUILTIN_RATES, source: "builtin", updatedAt: "2026-11-16", fetchedAt: null };

const yenPerUnit = (perYen) => Number((1 / perYen).toPrecision(4));

/** @param {{ file?: string | null, fetchImpl?: typeof fetch, now?: () => number }} options */
export function createRateProvider({ file = null, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let cache = null;
  if (file) {
    try { cache = JSON.parse(readFileSync(file, "utf8")); } catch { cache = null; }
  }
  let inflight = null;
  let retryAfter = 0;

  async function refresh() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetchImpl(SOURCE_URL, { signal: controller.signal });
      const body = await response.json();
      if (!response.ok || body?.result !== "success" || !body.rates) throw new Error("rates unavailable");
      const rates = Object.fromEntries(CURRENCY_CODES
        .filter((code) => Number.isFinite(Number(body.rates[code])) && Number(body.rates[code]) > 0)
        .map((code) => [code, yenPerUnit(Number(body.rates[code]))])
        .filter(([, rate]) => Number.isFinite(rate) && rate > 0));
      if (!Object.keys(rates).length) throw new Error("rates unavailable");
      cache = { rates, source: "open.er-api.com", updatedAt: body.time_last_update_utc || null, fetchedAt: new Date(now()).toISOString() };
      if (file) {
        try { writeFileSync(file, `${JSON.stringify(cache, null, 2)}\n`); } catch { /* 保存できなくても今回の値は使える */ }
      }
    } finally { clearTimeout(timer); }
  }

  return {
    async get() {
      const fresh = cache?.fetchedAt && now() - Date.parse(cache.fetchedAt) < MAX_AGE_MS;
      if (!fresh && now() >= retryAfter) {
        inflight ||= refresh().catch(() => { retryAfter = now() + RETRY_DELAY_MS; }).finally(() => { inflight = null; });
        await inflight;
      }
      const base = cache?.rates ? cache : BUILTIN;
      // 取得できなかった通貨は目安の表で補う
      return { ...base, rates: { ...BUILTIN_RATES, ...base.rates } };
    }
  };
}
