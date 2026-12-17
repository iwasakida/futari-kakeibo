import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as domain from "../js/domain.js";
import * as store from "../js/store.js";

test("起動前の案内と一度だけの自動再読み込み、タブ復帰時の描き直し", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /id="app"[^>]*><div[^>]*>.*家計簿を読み込んでいます.*再読み込み/s);
  let reloads = 0;
  let retry = null;
  let delay;
  const heading = { textContent: "" };
  const help = { hidden: true };
  const loading = { querySelector: () => heading };
  const bootScript = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const bootContext = {
    document: { getElementById: (id) => id === "initial-loading" ? loading : help },
    sessionStorage: { getItem: () => retry, setItem: (_key, value) => { retry = value; } },
    location: { reload: () => { reloads++; } },
    setTimeout: (callback, milliseconds) => { delay = milliseconds; callback(); }
  };
  vm.runInNewContext(bootScript, bootContext);
  assert.equal(delay, 17000);
  assert.equal(reloads, 1);
  assert.equal(retry, "1");
  vm.runInNewContext(bootScript, bootContext);
  assert.equal(reloads, 1, "再読み込みを繰り返さない");
  assert.equal(heading.textContent, "家計簿を開けません");
  assert.equal(help.hidden, false);

  const source = (await readFile(new URL("../js/app.js", import.meta.url), "utf8"))
    .replace(/import \{[\s\S]*?\} from "[^"\n]+";/g, "")
    .replace(/start\(\);\s*$/, "state = seedState(); lastSavedState = cloneState(state); render();");
  const listeners = {};
  const root = { innerHTML: "", get childElementCount() { return this.innerHTML ? 1 : 0; } };
  const state = store.seedState();
  const context = vm.createContext({
    ...domain, ...store,
    loadState: async () => ({ state, storage: {} }),
    window: { addEventListener: (name, fn) => { listeners[name] = fn; }, matchMedia: () => ({ matches: false }), scrollTo() {} },
    document: {
      hidden: false,
      body: { classList: { toggle() {} } },
      querySelector: (selector) => selector === "#toast" ? { classList: { add() {}, remove() {} } } : root,
      addEventListener() {}
    },
    setInterval() {}, setTimeout() {}
  });
  vm.runInContext(source, context);
  vm.runInContext('view = "assets"; render();', context);
  assert.match(root.innerHTML, /資産/);
  root.innerHTML = "復帰前の画面";
  listeners.pageshow({ persisted: true });
  assert.match(root.innerHTML, /資産/);
  vm.runInContext('formDirty = true;', context);
  root.innerHTML = "入力中の画面";
  listeners.pageshow({ persisted: true });
  assert.equal(root.innerHTML, "入力中の画面", "入力中の内容は描き直さない");
  vm.runInContext('formDirty = false;', context);
  root.innerHTML = "";
  listeners.pageshow({ persisted: true });
  assert.match(root.innerHTML, /資産/);
});
