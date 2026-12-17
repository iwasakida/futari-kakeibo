import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import * as domain from "../js/domain.js";
import * as store from "../js/store.js";
import { createServer } from "../scripts/server.js";
import { openStateDatabase } from "../scripts/state-db.js";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("電波がなくても開けるよう、画面に必要なファイルをすべて端末へ保存する", async () => {
  const worker = await read("sw.js");
  const shell = JSON.parse(worker.match(/const SHELL_FILES = (\[[\s\S]*?\]);/)[1].replace(/,\s*\]/, "]"));
  const needed = new Set(["./", "./index.html", "./styles.css", "./manifest.webmanifest", "./icon.svg", "./apple-touch-icon.png"]);
  const visit = async (file) => {
    if (needed.has(`./${file}`)) return;
    needed.add(`./${file}`);
    const source = await read(file);
    for (const [, path] of source.matchAll(/from "\.\/([^"]+)"/g)) await visit(`js/${path}`);
  };
  await visit("js/app.js");
  assert.deepEqual([...needed].sort(), [...shell].sort());
  assert.match(worker, /url\.pathname\.startsWith\("\/api\/"\)[^\n]*\) return;/, "家計簿・メモのデータは保存しない");
  const html = await read("index.html");
  assert.match(html, /<link rel="manifest" href="\.\/manifest\.webmanifest">/);
});

test("サーバーは画面ファイルを毎回確認させ、マニフェストを正しい形式で返す", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-offline-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const worker = await fetch(`${base}/sw.js`);
  assert.equal(worker.headers.get("content-type"), "text/javascript");
  assert.equal(worker.headers.get("cache-control"), "no-cache");
  const manifest = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(manifest.headers.get("content-type"), "application/manifest+json");
  assert.equal((await manifest.json()).display, "standalone");
});

test("家計簿のデータを読めないときは、保存済みのメモだけを開き、接続が戻ると通常表示に戻る", async () => {
  const source = (await read("js/app.js")).replace(/import \{[\s\S]*?\} from "[^"\n]+";/g, "");
  const root = { innerHTML: "" };
  const toasts = [];
  let online = false;
  let memoStarted = 0;
  let mounted = 0;
  const state = store.seedState();
  const fakeMemo = {
    hasLocalData: () => true,
    start: () => { memoStarted += 1; },
    mount: () => { mounted += 1; },
    isEditing: () => false
  };
  const context = vm.createContext({
    ...domain, ...store,
    createMemo: () => fakeMemo,
    loadState: async () => {
      if (!online) throw new TypeError("Load failed");
      return { state, storage: {} };
    },
    listBackups: async () => ({ backups: [] }),
    window: { addEventListener() {}, matchMedia: () => ({ matches: false }), scrollTo() {}, isSecureContext: false, location: { search: "" } },
    document: {
      hidden: false,
      body: { classList: { toggle() {} } },
      querySelector: (selector) => selector === "#toast"
        ? { set textContent(value) { toasts.push(value); }, classList: { add() {}, remove() {} } }
        : selector === ".offline-notice" ? { remove() { root.innerHTML = root.innerHTML.replace(/<p class="notice warning offline-notice"[\s\S]*?<\/p>/, ""); } } : root,
      addEventListener() {}
    },
    setInterval() {}, setTimeout, clearTimeout
  });
  vm.runInContext(source.replace(/start\(\);\s*$/, "globalThis.__started = start();"), context);
  await context.__started;
  assert.match(root.innerHTML, /家計簿のデータを読み込めません/);
  assert.match(root.innerHTML, /data-reconnect-state/);
  assert.match(root.innerHTML, /id="memo-mount"/);
  assert.ok(memoStarted >= 1, "家計簿のデータを待たずにメモを始める");
  assert.equal(mounted, 1);
  assert.equal(vm.runInContext("view", context), "memo");

  vm.runInContext('document.addEventListener = () => {};', context);
  online = true;
  await vm.runInContext("loadSharedState()", context);
  assert.doesNotMatch(root.innerHTML, /家計簿のデータを読み込めません/);
  assert.equal(vm.runInContext("view", context), "memo", "見ていたメモ画面のまま");
  assert.ok(memoStarted >= 2, "start()は何度呼ばれてもよい（メモ側で二重に動かない）");
  assert.ok(toasts.includes("接続が戻りました"));
});

test("確認はすべてアプリと同じ見た目の確認画面を使う（標準のconfirmは非対応環境の予備だけ）", async () => {
  for (const file of ["js/app.js", "js/memo.js"]) {
    const source = await read(file);
    const calls = [...source.matchAll(/(?<![\w.])confirm\(/g)].length;
    assert.equal(calls, file === "js/app.js" ? 1 : 0, `${file}: confirm() calls`);
  }
  const app = await read("js/app.js");
  assert.match(app, /typeof askConfirm !== "function"[^\n]*return confirm\(/, "予備のconfirmは確認画面が使えないときだけ");
  assert.ok([...app.matchAll(/await ask\(/g)].length >= 9);
});

test("家計簿のデータを待たずに画面の枠とメモを表示し、前回の画面で開く", async () => {
  const source = (await read("js/app.js")).replace(/import \{[\s\S]*?\} from "[^"\n]+";/g, "");
  const root = { innerHTML: "", querySelector: (selector) => selector === ".loading-state" && root.innerHTML.includes("loading-state") ? {} : selector === ".sidebar" && root.innerHTML.includes("sidebar") ? {} : null };
  let mounted = 0;
  let resolveState;
  const saved = { "futari-kakeibo:last-view": "memo" };
  const state = store.seedState();
  const context = vm.createContext({
    ...domain, ...store,
    createMemo: () => ({ hasLocalData: () => true, start() {}, mount: () => { mounted += 1; }, isEditing: () => false }),
    loadState: () => new Promise((resolve) => { resolveState = resolve; }),
    listBackups: async () => ({ backups: [] }),
    window: {
      addEventListener() {}, matchMedia: () => ({ matches: false }), scrollTo() {}, isSecureContext: false, location: { search: "" },
      localStorage: { getItem: (key) => saved[key] ?? null, setItem: (key, value) => { saved[key] = value; } }
    },
    document: {
      hidden: false,
      body: { classList: { toggle() {} } },
      querySelector: (selector) => selector === "#toast" ? { classList: { add() {}, remove() {} } } : root,
      addEventListener() {}
    },
    setInterval() {}, setTimeout() {}, clearTimeout() {}
  });
  vm.runInContext(source.replace(/start\(\);\s*$/, "globalThis.__started = start();"), context);
  // データはまだ届いていないが、メモ画面とナビゲーションは表示済み
  assert.equal(vm.runInContext("view", context), "memo");
  assert.match(root.innerHTML, /class="sidebar"/);
  assert.match(root.innerHTML, /id="memo-mount"/);
  assert.equal(mounted, 1);
  // ほかの画面は読み込み中の表示（メモへ戻るボタン付き）になり、前回の画面として覚える
  vm.runInContext('navigate("home")', context);
  assert.match(root.innerHTML, /家計簿を読み込んでいます/);
  assert.match(root.innerHTML, /data-view="memo"/);
  assert.equal(saved["futari-kakeibo:last-view"], "home");
  resolveState({ state, storage: {} });
  await context.__started;
  assert.match(root.innerHTML, /家計のまとめ/);
});

test("新しい版を受け取っても、使っている画面を勝手に読み込み直さない", async () => {
  const app = await read("js/app.js");
  const body = app.slice(app.indexOf("function applyShellUpdate()"), app.indexOf("\n}\n", app.indexOf("function applyShellUpdate()")));
  assert.doesNotMatch(body, /reload\(/);
  // 再読み込みするのは、利用者が「ページを再読み込み」を押したときだけ
  assert.equal([...app.matchAll(/location\.reload\(\)/g)].length, 1);
});
