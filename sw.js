// アプリの画面ファイルを端末に保存し、開くときは保存分ですぐ表示する（電波がなくても開ける）。
// 更新は「版」単位で行う：新しい版のファイルを全部そろえてから切り替えるので、
// 古いファイルと新しいファイルが混ざって画面が崩れることがない。家計簿・メモのデータ（/api/）は扱わない。
const PREFIX = "futari-kakeibo-shell-";
const META_CACHE = "futari-kakeibo-meta";
const SHELL_FILES = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./icon.svg",
  "./apple-touch-icon.png",
  "./js/app.js",
  "./js/domain.js",
  "./js/store.js",
  "./js/memo.js",
  "./js/memo-core.js",
  "./js/confirm-dialog.js",
];

async function currentCacheName() {
  const meta = await caches.open(META_CACHE);
  const saved = await meta.match("./current-shell");
  return saved ? saved.text() : null;
}

async function latestVersion() {
  const response = await fetch("./shell-version", { cache: "no-store" });
  if (!response.ok) throw new Error("version unavailable");
  return (await response.json()).version;
}

// 新しい版のファイルを全部取り込み、そろったときだけ「今の版」にする
async function installVersion(version) {
  const name = `${PREFIX}${version}`;
  const cache = await caches.open(name);
  try {
    await Promise.all(SHELL_FILES.map(async (path) => {
      const response = await fetch(path, { cache: "no-store" });
      if (!response.ok) throw new Error(`${path}: ${response.status}`);
      await cache.put(path, response);
    }));
  } catch (error) {
    await caches.delete(name);
    throw error;
  }
  const meta = await caches.open(META_CACHE);
  await meta.put("./current-shell", new Response(name));
  for (const key of await caches.keys()) {
    if (key.startsWith(PREFIX) && key !== name) await caches.delete(key);
  }
  return name;
}

const notifyUpdated = async () => {
  for (const client of await self.clients.matchAll({ type: "window" })) client.postMessage({ type: "shell-updated" });
};

let checking = null;
function checkForUpdate() {
  if (!checking) {
    checking = (async () => {
      try {
        const version = await latestVersion();
        const current = await currentCacheName();
        if (current === `${PREFIX}${version}`) return;
        await installVersion(version);
        if (current) await notifyUpdated();
      } catch { /* 電波がない・途中で止まったときは、今の版のまま（次回また確認する） */ }
      finally { checking = null; }
    })();
  }
  return checking;
}

self.addEventListener("install", (event) => {
  event.waitUntil(latestVersion().then(installVersion).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

async function fromCurrentVersion(event) {
  const { request } = event;
  const navigate = request.mode === "navigate";
  const name = await currentCacheName();
  if (name) {
    const cache = await caches.open(name);
    const hit = await cache.match(navigate ? "./index.html" : request, { ignoreSearch: true });
    if (hit) {
      if (navigate) event.waitUntil(checkForUpdate());
      return hit;
    }
  }
  return fetch(request);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/") || url.pathname === "/shell-version") return;
  event.respondWith(fromCurrentVersion(event));
});
