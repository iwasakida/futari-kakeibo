import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { loadState, saveState, seedState } from "../js/store.js";

// 大きな保存は gzip で届くので、テストでは展開してから比べる
const sentJson = (options) => JSON.parse(options.headers["Content-Encoding"] === "gzip"
  ? gunzipSync(options.body).toString("utf8")
  : options.body);
const largeState = () => {
  const state = seedState();
  for (let index = 0; index < 60; index += 1) {
    state.expenses.push({ ...state.expenses[0], id: `large_${index}`, memo: `大きな家計簿の確認 ${index}` });
  }
  return state;
};

test("localStorageが利用不能でもSQLite APIだけで読み書きする", async () => {
  const oldFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() { throw new Error("localStorageへアクセスしました"); }
  });
  const state = seedState();
  let request;
  globalThis.fetch = async (_url, options) => {
    request = options;
    return new Response(JSON.stringify(options?.method === "PUT"
      ? { ok: true, storage: { method: "ローカルSQLite" } }
      : { state, storage: { method: "ローカルSQLite" } }), {
    status: 200, headers: { "Content-Type": "application/json" }
    });
  };
  try {
    assert.equal((await loadState()).state.selectedMonth, state.selectedMonth);
    assert.equal((await saveState(state, "expense-created")).ok, true);
    assert.deepEqual(sentJson(request), state);
    assert.equal(request.headers["X-Kakeibo-Operation"], "expense-created");
    // 家計簿全体が大きいときは gzip で圧縮して送る
    const large = largeState();
    assert.equal((await saveState(large, "expense-created")).ok, true);
    assert.equal(request.headers["Content-Encoding"], "gzip");
    assert.ok(request.body.length < JSON.stringify(large).length / 3);
    assert.deepEqual(sentJson(request), large);
  } finally {
    globalThis.fetch = oldFetch;
    delete globalThis.localStorage;
  }
});

test("通信が応答しない場合は中断して再試行可能なエラーを返す", async () => {
  const oldFetch = globalThis.fetch;
  const oldTimeout = globalThis.setTimeout;
  const oldClearTimeout = globalThis.clearTimeout;
  let abort;
  let delay;
  let cleared = false;
  globalThis.setTimeout = (callback, milliseconds) => { abort = callback; delay = milliseconds; return 1; };
  globalThis.clearTimeout = () => { cleared = true; };
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  try {
    const pending = saveState(seedState());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(delay, 15000);
    abort();
    await assert.rejects(pending, /通信が15秒以内に完了しませんでした/);
    assert.equal(cleared, true);
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.setTimeout = oldTimeout;
    globalThis.clearTimeout = oldClearTimeout;
  }
});

test("保存では元の状態を送らず、サーバーに求められたときだけ付けて送り直す", async () => {
  const oldFetch = globalThis.fetch;
  const state = largeState();
  const sent = [];
  globalThis.fetch = async (_url, options) => {
    const body = sentJson(options);
    sent.push(body);
    const needBase = sent.length === 1;
    return new Response(JSON.stringify(needBase ? { error: "元の状態を付けて送り直してください", needBase: true } : { ok: true, storage: {} }), {
      status: needBase ? 409 : 200, headers: { "Content-Type": "application/json" }
    });
  };
  try {
    assert.equal((await saveState(state, null, "2026-11-28T00:00:00.000Z", state)).ok, true);
    assert.equal(sent.length, 2);
    assert.equal("baseState" in sent[0], false);
    assert.deepEqual(sent[1].baseState, state);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
