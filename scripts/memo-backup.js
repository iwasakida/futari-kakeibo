import Database from "better-sqlite3";
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BACKUP_LIMIT = 30;
const BACKUP_PATTERN = /^memo-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9-]{36}\.sqlite$/;

/** SQLiteのオンラインバックアップで、共有メモ・書式・並び順・家計簿を一緒に保存する。 */
export async function backupMemo(dbFile, directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `memo-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.sqlite`;
  const file = join(directory, name);
  const temporary = `${file}.partial`;
  const source = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    for (const table of ["memo_meta", "memo_sections", "memo_items", "memo_ops"]) {
      if (!source.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        throw new Error(`共有メモのテーブルがありません: ${table}`);
      }
    }
    await source.backup(temporary);
    await chmod(temporary, 0o600);
    const saved = new Database(temporary, { fileMustExist: true });
    try {
      saved.pragma("journal_mode = DELETE");
      const result = saved.pragma("integrity_check", { simple: true });
      if (result !== "ok") throw new Error(`バックアップの整合性確認に失敗: ${result}`);
    } finally { saved.close(); }
    await rename(temporary, file);
    // 新しいバックアップが正常にできてから、この処理専用の古い世代だけ整理する。
    const names = (await readdir(directory)).filter((entry) => BACKUP_PATTERN.test(entry)).sort();
    for (const old of names.slice(0, -BACKUP_LIMIT)) await rm(join(directory, old));
    return file;
  } finally {
    source.close();
    await rm(temporary, { force: true });
  }
}

/** 毎日23時（日本時間）。停止・スリープで過ぎた場合は起動・復帰後に補う。 */
export function startMemoBackups(dbFile, directory) {
  let running = null;
  let stopped = false;
  const check = () => {
    if (stopped) return Promise.resolve(null);
    if (running) return running;
    running = (async () => {
      const now = Date.now();
      const slot = new Date(now + 9 * 60 * 60 * 1000);
      slot.setUTCHours(23, 0, 0, 0);
      let due = slot.getTime() - 9 * 60 * 60 * 1000;
      if (due > now) due -= 24 * 60 * 60 * 1000;
      let names;
      try { names = await readdir(directory); }
      catch (error) { if (error.code !== "ENOENT") throw error; names = []; }
      const latest = names.filter((name) => BACKUP_PATTERN.test(name)).sort().at(-1);
      if (latest) {
        const stamp = latest.slice(5, 29).replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/, "T$1:$2:$3.$4Z");
        if (Date.parse(stamp) >= due) return null;
      }
      if (stopped) return null;
      const file = await backupMemo(dbFile, directory);
      console.log(`共有メモの自動バックアップを作成しました: ${file}`);
      return file;
    })().finally(() => { running = null; });
    return running;
  };
  const run = () => { void check().catch((error) => console.error(`共有メモの自動バックアップに失敗（1分後に再試行）: ${error.message}`)); };
  const timer = setInterval(run, 60 * 1000);
  timer.unref?.();
  run();
  return { check, stop() { stopped = true; clearInterval(timer); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dbFile = process.env.KAKEIBO_DB_FILE || fileURLToPath(new URL("../data/kakeibo.sqlite", import.meta.url));
  const directory = join(process.env.KAKEIBO_BACKUP_DIR || join(dirname(dbFile), "backups"), "memo");
  console.log(`共有メモを含むDB全体のバックアップを作成しました: ${await backupMemo(dbFile, directory)}`);
}
