import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as domain from "../js/domain.js";
import * as store from "../js/store.js";

const source = (await readFile(new URL("../js/app.js", import.meta.url), "utf8"))
  .replace(/import \{[\s\S]*?\} from "[^"\n]+";/g, "")
  .replace(/start\(\);\s*$/, "state = loadState(); lastSavedState = cloneState(state); render();");

function renderWithStorage(storage, width = 1440) {
  const root = { innerHTML: "" };
  const listeners = {};
  const state = store.seedState();
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value))
  };
  const context = vm.createContext({
    ...domain, ...store, loadState: () => state,
    window: { matchMedia: () => ({ matches: width <= 520 }), localStorage },
    document: { querySelector: () => root, addEventListener: (name, fn) => { listeners[name] = fn; } }
  });
  vm.runInContext(source, context);
  return { root, state, listeners };
}

const storage = new Map();
const first = renderWithStorage(storage);
assert.ok(first.root.innerHTML.includes('data-trend-period="12" aria-pressed="true"'));
const settingsBefore = structuredClone(first.state.settings);
first.listeners.click({ target: { closest: () => ({ dataset: { trendPeriod: "6" } }) } });
assert.equal(storage.get("futari-kakeibo:home-trend-period"), "6");
assert.ok(first.root.innerHTML.includes('class="trend-chart utility-chart income-chart period-6"'));
assert.ok(first.root.innerHTML.includes('data-trend-period="6" aria-pressed="true"'));
assert.deepEqual(first.state.settings, settingsBefore);

const restored = renderWithStorage(storage);
assert.ok(restored.root.innerHTML.includes('class="trend-chart utility-chart income-chart period-6"'));
assert.ok(restored.root.innerHTML.includes('data-trend-period="6" aria-pressed="true"'));

storage.set("futari-kakeibo:home-trend-period", "invalid");
const fallback = renderWithStorage(storage);
assert.ok(fallback.root.innerHTML.includes('data-trend-period="12" aria-pressed="true"'));

const unavailable = renderWithStorage({
  get() { throw new Error("storage unavailable"); },
  set() { throw new Error("storage unavailable"); }
});
assert.ok(unavailable.root.innerHTML.includes('data-trend-period="12" aria-pressed="true"'));

console.log("Home trend period persistence and fallback checked without mutating state.settings");
