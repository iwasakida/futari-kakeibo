import { cp, mkdir, rm } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });
await mkdir("dist/js", { recursive: true });
await cp("index.html", "dist/index.html");
await cp("styles.css", "dist/styles.css");
await cp("sw.js", "dist/sw.js");
await cp("manifest.webmanifest", "dist/manifest.webmanifest");
await cp("icon.svg", "dist/icon.svg");
await cp("apple-touch-icon.png", "dist/apple-touch-icon.png");
await cp("js", "dist/js", { recursive: true });
await cp("licenses/iconoir.txt", "dist/licenses/iconoir.txt");
console.log("dist/ に本番用ファイルを生成しました");
