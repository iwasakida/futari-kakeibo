import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");

assert.match(css, /@media \(max-width: 800px\) \{[\s\S]*?input, select, textarea \{ font-size: 16px; \}/);
assert.match(html, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
assert.doesNotMatch(html, /(?:user-scalable\s*=\s*no|maximum-scale\s*=\s*1)/i);

console.log("Mobile form controls retain 16px text and user zoom remains enabled");
