import { readFile } from "node:fs/promises";

const files = ["index.html", "styles.css", "sw.js", "manifest.webmanifest", "icon.svg", "js/domain.js", "js/store.js", "js/app.js", "js/memo-core.js", "js/memo.js", "js/confirm-dialog.js", "scripts/server.js", "scripts/state-db.js", "scripts/memo-db.js", "scripts/memo-backup.js", "scripts/check-mobile-layout.js", "scripts/change-log.js", "scripts/exchange-rates.js", "scripts/export-data.js"];
const problems = [];
for (const file of files) {
  const text = await readFile(file, "utf8");
  if (/\t/.test(text)) problems.push(`${file}: タブ文字があります`);
  if (/[ \t]+$/m.test(text)) problems.push(`${file}: 行末空白があります`);
  if (!text.endsWith("\n")) problems.push(`${file}: 最終改行がありません`);
}
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`${files.length} files checked`);
