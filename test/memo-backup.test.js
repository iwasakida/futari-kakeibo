import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { backupMemo, startMemoBackups } from "../scripts/memo-backup.js";
import { openMemoStore } from "../scripts/memo-db.js";
import { createServer } from "../scripts/server.js";
import { openStateDatabase } from "../scripts/state-db.js";

test("共有メモの内容・書式・ピン順をWALから読み戻せるDBに保存し、30世代だけ保持する", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "memo-backup-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const dbFile = join(directory, "source.sqlite");
  const db = new Database(dbFile);
  context.after(() => db.close());
  db.pragma("journal_mode = WAL");
  const memo = openMemoStore(db);
  memo.applyOps("test", [
    { type: "addSection", id: "s", title: "買うもの", position: "i" },
    { type: "setPinned", id: "s", pinned: true },
    { type: "addItem", id: "i", sectionId: "s", text: "牛乳", position: "i" },
    { type: "setStyle", id: "i", bold: true, color: "blue" }
  ].map((op, index) => ({ ...op, opId: `op_${index}` })));
  const backups = join(directory, "backups");
  const first = await backupMemo(dbFile, backups);
  const restored = join(directory, "restored.sqlite");
  await writeFile(restored, await readFile(first));
  const saved = new Database(restored);
  try {
    assert.deepEqual(openMemoStore(saved).changesSince(0), memo.changesSince(0));
  } finally { saved.close(); }
  const unrelated = join(backups, "manual.sqlite");
  await writeFile(unrelated, "keep");
  for (let index = 0; index < 30; index += 1) await backupMemo(dbFile, backups);
  assert.equal((await readdir(backups)).filter((name) => name.startsWith("memo-")).length, 30);
  assert.equal(await readFile(unrelated, "utf8"), "keep");
  await assert.rejects(backupMemo(join(directory, "missing.sqlite"), backups));
  assert.equal((await readdir(backups)).filter((name) => name.startsWith("memo-")).length, 30);
});

test("アプリ内の日次処理は23時JSTに実行し、重複・再起動を避け、停止中の予定を補う", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-18T13:59:00Z") });
  const directory = await mkdtemp(join(tmpdir(), "memo-schedule-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "source.sqlite");
  const db = new Database(file);
  openMemoStore(db);
  db.close();
  const backups = join(directory, "memo");
  let scheduler = startMemoBackups(file, backups);
  context.after(() => scheduler.stop());
  assert.ok(await scheduler.check(), "初回はすぐ保存する");
  assert.equal(await scheduler.check(), null, "同じ予定を重複実行しない");
  scheduler.stop();
  scheduler = startMemoBackups(file, backups);
  assert.equal(await scheduler.check(), null, "再起動後もファイルから実行済みと判断する");
  context.mock.timers.tick(60 * 1000);
  assert.ok(await scheduler.check(), "14時UTC（23時JST）で次のバックアップを作る");
  context.mock.timers.tick(3 * 24 * 60 * 60 * 1000);
  assert.ok(await scheduler.check(), "複数日停止していても最新の1回分だけ補う");
  assert.equal(await scheduler.check(), null);
  assert.equal((await readdir(backups)).length, 3);
  scheduler.stop();
  context.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.equal(await scheduler.check(), null, "停止後は処理しない");
});

test("日次バックアップが失敗しても次の確認で再試行できる", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "memo-retry-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "source.sqlite");
  const db = new Database(file);
  openMemoStore(db);
  db.close();
  const backups = join(directory, "blocked");
  await writeFile(backups, "not a directory");
  const errorLog = context.mock.method(console, "error", () => {});
  const scheduler = startMemoBackups(file, backups);
  context.after(() => scheduler.stop());
  await assert.rejects(scheduler.check());
  assert.equal(errorLog.mock.callCount(), 1);
  await rm(backups);
  assert.ok(await scheduler.check());
  assert.equal((await readdir(backups)).length, 1);
});

test("サーバー起動だけで共有メモのバックアップが作成される", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "memo-server-backup-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    storage.db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const backupDirectory = join(directory, "backups", "memo");
  let files = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    files = (await readdir(backupDirectory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })).filter((name) => name.endsWith(".sqlite"));
    if (files.length) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(files.length, 1);
  const saved = new Database(join(backupDirectory, files[0]), { readonly: true });
  try {
    assert.equal(saved.pragma("integrity_check", { simple: true }), "ok");
    assert.ok(saved.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memo_items'").get());
  } finally { saved.close(); }
});
