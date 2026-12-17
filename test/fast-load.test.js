import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "../scripts/server.js";
import { openStateDatabase } from "../scripts/state-db.js";

const raw = (port, path, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port, path, headers }, (response) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, size: Buffer.concat(chunks).length }));
  }).on("error", reject);
});

test("画面ファイルと家計簿データは圧縮して送り、変わっていなければ本文を送らない", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-fast-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const { port } = server.address();

  for (const path of ["/js/app.js", "/styles.css", "/api/state"]) {
    const plain = await raw(port, path);
    const br = await raw(port, path, { "Accept-Encoding": "gzip, deflate, br" });
    assert.equal(br.headers["content-encoding"], "br", path);
    assert.ok(br.size < plain.size / 3, `${path}: ${br.size} < ${plain.size}/3`);
    const etag = br.headers.etag;
    assert.ok(etag, `${path} has ETag`);
    const again = await raw(port, path, { "Accept-Encoding": "br", "If-None-Match": etag });
    assert.equal(again.status, 304, `${path} unchanged → 304`);
    assert.equal(again.size, 0);
  }
  const gzip = await raw(port, "/js/app.js", { "Accept-Encoding": "gzip" });
  assert.equal(gzip.headers["content-encoding"], "gzip");
  assert.equal((await raw(port, "/README.md")).status, 404, "公開対象は画面ファイルに限定する");
});

test("最初の表示に必要なモジュールと家計簿データを並列に読み込み始める", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const worker = await readFile(new URL("../sw.js", import.meta.url), "utf8");
  const modules = [...worker.matchAll(/"\.\/(js\/[^"]+\.js)"/g)].map((match) => match[1]);
  assert.ok(modules.length >= 6);
  for (const file of modules) assert.match(html, new RegExp(`<link rel="modulepreload" href="\\./${file.replace(".", "\\.")}">`), file);
  assert.match(html, /<link rel="preload" href="\/api\/state" as="fetch" crossorigin="anonymous">/);
});

test("画面ファイル一式の版を返し、ファイルが同じなら同じ値になる（端末は一式そろえてから入れ替える）", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-version-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const first = await fetch(`${base}/shell-version`);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const { version } = await first.json();
  assert.match(version, /^[0-9a-f]{16}$/);
  assert.equal((await fetch(`${base}/shell-version`).then((response) => response.json())).version, version);
  const worker = await readFile(new URL("../sw.js", import.meta.url), "utf8");
  assert.match(worker, /installVersion/);
  assert.match(worker, /currentCacheName/);
});
