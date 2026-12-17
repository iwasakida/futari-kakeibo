import http from "node:http";
import { createHash } from "node:crypto";
import { brotliCompressSync, constants as zlibConstants, gunzipSync, gzipSync } from "node:zlib";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateState } from "../js/store.js";
import { openStateDatabase } from "./state-db.js";
import { openMemoStore } from "./memo-db.js";
import { startMemoBackups } from "./memo-backup.js";
import { createRateProvider } from "./exchange-rates.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const defaultDbFile = fileURLToPath(new URL("../data/kakeibo.sqlite", import.meta.url));
const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json; charset=utf-8", ".jpg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json" };
const MAX_JSON_BYTES = 2 * 1024 * 1024;

// 変更履歴に残す「誰が（メンバーID）・どの端末で」
const requestMeta = (request) => ({
  actor: String(request.headers["x-kakeibo-actor"] || ""),
  device: String(request.headers["x-kakeibo-device"] || "")
});

// 画面ファイル一式の「版」。どれか1つでも変わると値が変わる。端末はこれを見て、一式をまとめて入れ替える
const SHELL_FILES = [
  "index.html", "styles.css", "manifest.webmanifest", "icon.svg", "apple-touch-icon.png", "sw.js",
  "js/app.js", "js/domain.js", "js/store.js", "js/memo.js", "js/memo-core.js", "js/confirm-dialog.js"
];
let shellVersionCache = { stamp: "", version: "" };
async function shellVersion() {
  const files = SHELL_FILES;
  const stats = await Promise.all(files.map((file) => stat(join(projectRoot, file))));
  const stamp = files.map((file, index) => `${file}:${stats[index].size}:${stats[index].mtimeMs}`).join("|");
  if (stamp !== shellVersionCache.stamp) {
    const hash = createHash("sha1");
    for (const file of files) hash.update(file).update(await readFile(join(projectRoot, file)));
    shellVersionCache = { stamp, version: hash.digest("hex").slice(0, 16) };
  }
  return shellVersionCache.version;
}

const COMPRESSIBLE = /^(?:text\/|application\/(?:json|manifest\+json))/;

/**
 * 本文を圧縮して返す。GETは内容のETagを付け、変わっていなければ304で本文を送らない
 * （iPhoneから開くときの転送量と、2秒ごとの同期確認の通信を減らす）。
 */
function sendBody(response, status, body, headers) {
  const request = response.req;
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const out = { ...headers, Vary: "Accept-Encoding" };
  if (!response.hasHeader("Cache-Control") && !out["Cache-Control"]) out["Cache-Control"] = "no-cache";
  if (status === 200 && request?.method === "GET") {
    const etag = `W/"${createHash("sha1").update(buffer).digest("base64url")}"`;
    out.ETag = etag;
    const match = String(request.headers["if-none-match"] || "");
    if (match.split(",").map((tag) => tag.trim()).includes(etag)) {
      response.writeHead(304, out);
      return response.end();
    }
  }
  let payload = buffer;
  const accept = String(request?.headers["accept-encoding"] || "");
  if (buffer.length > 1024 && COMPRESSIBLE.test(out["Content-Type"] || "")) {
    if (/\bbr\b/.test(accept)) {
      payload = brotliCompressSync(buffer, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
      out["Content-Encoding"] = "br";
    } else if (/\bgzip\b/.test(accept)) {
      payload = gzipSync(buffer, { level: 6 });
      out["Content-Encoding"] = "gzip";
    }
  }
  out["Content-Length"] = payload.length;
  response.writeHead(status, out);
  response.end(request?.method === "HEAD" ? undefined : payload);
}

const sendJson = (response, status, body) =>
  sendBody(response, status, JSON.stringify(body), { "Content-Type": "application/json; charset=utf-8" });

async function readJson(request) {
  if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
    const error = new Error("Content-Typeはapplication/jsonにしてください"); error.status = 415; throw error;
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) {
      const error = new Error("JSONが上限の2MBを超えています"); error.status = 413; throw error;
    }
    chunks.push(chunk);
  }
  let body = Buffer.concat(chunks);
  // スマホからの保存は gzip で圧縮して届く（送信量を約10分の1にするため）
  if (String(request.headers["content-encoding"] || "").toLowerCase() === "gzip") {
    try { body = gunzipSync(body, { maxOutputLength: MAX_JSON_BYTES }); }
    catch (cause) {
      const tooLarge = /** @type {any} */ (cause)?.code === "ERR_BUFFER_TOO_LARGE";
      const error = new Error(tooLarge ? "JSONが上限の2MBを超えています" : "圧縮されたJSONを展開できません");
      error.status = tooLarge ? 413 : 400;
      throw error;
    }
  }
  try { return JSON.parse(body.toString("utf8")); }
  catch { const error = new Error("JSONを解析できません"); error.status = 400; throw error; }
}

const MEMO_HEARTBEAT_MS = 20000;

function memoChannel(memo) {
  const clients = new Set();
  const heartbeat = setInterval(() => {
    for (const client of clients) client.write(": ping\n\n");
  }, MEMO_HEARTBEAT_MS);
  heartbeat.unref?.();
  return {
    clients,
    open(request, response) {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      response.write(`retry: 2000\nevent: hello\ndata: ${JSON.stringify({ revision: memo.revision() })}\n\n`);
      clients.add(response);
      request.on("close", () => clients.delete(response));
    },
    broadcast(from) {
      if (!clients.size) return;
      const changes = memo.changesSince(from);
      const payload = `event: change\ndata: ${JSON.stringify({ ...changes, from })}\n\n`;
      for (const client of clients) client.write(payload);
    },
    close() {
      clearInterval(heartbeat);
      for (const client of clients) client.end();
      clients.clear();
    }
  };
}

export const createServer = (storage, options = {}) => {
  let memo = options.memo || null;
  if (!memo && storage.db) memo = openMemoStore(storage.db);
  const channel = memo ? memoChannel(memo) : null;
  const rates = options.rates || createRateProvider({ file: storage.dbFile ? join(dirname(storage.dbFile), "exchange-rates.json") : null });
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.startsWith("/api/memo")) {
        if (!memo) return sendJson(response, 503, { error: "共有メモの保存先を開けません" });
        if (url.pathname === "/api/memo" && request.method === "GET") {
          const since = Number(url.searchParams.get("since") || 0);
          response.setHeader("Cache-Control", "no-store");
          return sendJson(response, 200, memo.changesSince(Number.isInteger(since) ? since : 0));
        }
        if (url.pathname === "/api/memo/ops" && request.method === "POST") {
          const payload = await readJson(request);
          const result = memo.applyOps(payload?.clientId, payload?.ops);
          if (result.revision !== result.from) channel.broadcast(result.from);
          const since = Number.isInteger(payload?.since) ? payload.since : result.from;
          return sendJson(response, 200, { results: result.results, ...memo.changesSince(since) });
        }
        if (url.pathname === "/api/memo/events" && request.method === "GET") return channel.open(request, response);
        return sendJson(response, 404, { error: "APIが見つかりません" });
      }
      if (url.pathname === "/api/expenses" && request.method === "POST") {
        const expense = await readJson(request);
        return sendJson(response, 200, storage.addExpense(expense, requestMeta(request)));
      }
      if (url.pathname === "/api/state" && request.method === "GET") {
        const result = storage.read();
        const { state, ...storageInfo } = result;
        return sendJson(response, 200, {
          state,
          storage: { method: "ローカルSQLite", dbFile: storage.dbFile, ...storageInfo }
        });
      }
      if (url.pathname === "/api/state" && request.method === "PUT") {
        const payload = await readJson(request);
        const state = payload?.state || payload;
        const expectedUpdatedAt = payload?.expectedUpdatedAt || request.headers["if-match"] || null;
        const baseState = payload?.baseState || null;
        const operation = payload?.operation || request.headers["x-kakeibo-operation"] || null;
        try {
          validateState(state);
          const result = storage.save(state, operation, expectedUpdatedAt, baseState, requestMeta(request));
          const { state: savedState, ...storageResult } = result;
          return sendJson(response, 200, { ok: true, state: savedState, storage: { method: "ローカルSQLite", dbFile: storage.dbFile, ...storageResult } });
        } catch (error) {
          if (error.code === "BASE_REQUIRED") return sendJson(response, 409, { error: error.message, needBase: true });
          if (error.code === "STATE_CONFLICT") {
            const latest = storage.read();
            const { state: latestState, ...latestStorage } = latest;
            return sendJson(response, 409, {
              error: error.message,
              conflict: true,
              state: latestState,
              storage: { method: "ローカルSQLite", dbFile: storage.dbFile, ...latestStorage }
            });
          }
          error.status = error.status || 400;
          throw error;
        }
      }
      if (url.pathname === "/api/backup" && request.method === "GET") {
        const { state } = storage.read();
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="futari-kakeibo-${new Date().toISOString().slice(0, 10)}.json"`
        });
        return response.end(JSON.stringify({ exportedAt: new Date().toISOString(), ...state }, null, 2));
      }
      if (url.pathname === "/api/rates" && request.method === "GET") {
        response.setHeader("Cache-Control", "no-cache");
        return sendJson(response, 200, await rates.get());
      }
      if (url.pathname === "/api/history" && request.method === "GET") {
        if (typeof storage.listChanges !== "function") return sendJson(response, 503, { error: "変更履歴を読めません" });
        const before = Number(url.searchParams.get("before") || 0);
        return sendJson(response, 200, storage.listChanges({ before: Number.isInteger(before) ? before : 0, limit: Number(url.searchParams.get("limit") || 50) }));
      }
      if (url.pathname === "/api/backups" && request.method === "GET") {
        const { state: _state, ...info } = storage.read();
        return sendJson(response, 200, { backups: storage.listBackups(), storage: { method: "ローカルSQLite", dbFile: storage.dbFile, ...info } });
      }
      if (url.pathname === "/api/backups" && request.method === "POST") {
        const result = storage.createManualBackup();
        return sendJson(response, 201, { ok: true, fileName: result.fileName, storage: { method: "ローカルSQLite", dbFile: storage.dbFile, ...result } });
      }
      if (url.pathname === "/api/backups/restore" && request.method === "POST") {
        const payload = await readJson(request);
        let result;
        try { result = storage.restore(payload?.fileName, requestMeta(request)); }
        catch (error) { error.status = 400; throw error; }
        return sendJson(response, 200, { ok: true, fileName: result.fileName, storage: { method: "ローカルSQLite", dbFile: storage.dbFile, ...result } });
      }
      if (url.pathname.startsWith("/api/")) return sendJson(response, 404, { error: "APIが見つかりません" });
      if (url.pathname === "/shell-version") {
        response.setHeader("Cache-Control", "no-store");
        return sendJson(response, 200, { version: await shellVersion() });
      }
      const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      if (!SHELL_FILES.includes(file) && file !== "licenses/iconoir.txt") return response.writeHead(404).end();
      if (request.method !== "GET" && request.method !== "HEAD") return response.writeHead(405, { Allow: "GET, HEAD" }).end();
      const path = join(projectRoot, file);
      // 画面ファイルは毎回確認させ、更新がすぐ届くようにする（変わっていなければ304で本文は送らない）
      const body = await readFile(path).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!body) return response.writeHead(404).end();
      return sendBody(response, 200, body, {
        "Content-Type": types[extname(path)] || "application/octet-stream",
        "Cache-Control": "no-cache"
      });
    } catch (error) {
      sendJson(response, error.status || 500, { error: error.message || "サーバーエラー" });
    }
  });
  let memoBackups = null;
  server.on("listening", () => {
    if (memo && storage.dbFile && storage.backupDirectory) {
      memoBackups = startMemoBackups(storage.dbFile, join(storage.backupDirectory, "memo"));
    }
  });
  server.on("close", () => { memoBackups?.stop(); channel?.close(); });
  const close = server.close.bind(server);
  server.close = (callback) => { channel?.close(); server.closeAllConnections?.(); return close(callback); };
  return server;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  const dbFile = process.env.KAKEIBO_DB_FILE || defaultDbFile;
  const backupDirectory = process.env.KAKEIBO_BACKUP_DIR || join(dirname(dbFile), "backups");
  let storage;
  try {
    storage = openStateDatabase(dbFile, backupDirectory);
  } catch (error) {
    console.error(`SQLiteを開けません: ${error.message}`);
    const fail = () => { throw new Error(`SQLiteを開けません: ${error.message}`); };
    storage = { dbFile: resolve(dbFile), backupDirectory: resolve(backupDirectory), read: fail, save: fail };
  }
  const server = createServer(storage);
  server.listen(port, "127.0.0.1", () => {
    console.log(`http://127.0.0.1:${port}`);
    console.log(`SQLite: ${storage.dbFile}`);
    console.log(`Backups: ${storage.backupDirectory}`);
  });
}
