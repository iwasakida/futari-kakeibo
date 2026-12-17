import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "./server.js";
import { openStateDatabase } from "./state-db.js";
import { seedState, createMonth } from "../js/store.js";

// 実データには接続せず、多数の履歴を持つ一時DBで表示と横スクロールを確認する。
const directory = await mkdtemp(join(tmpdir(), "household-layout-"));
const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
const state = seedState();
for (let index = 0; index < 36; index += 1) {
  const key = new Date(Date.UTC(2023, 11 + index, 1)).toISOString().slice(0, 7);
  createMonth(state, key);
}
state.selectedMonth = "2026-11";
state.assetAccounts = ["member_a", "member_b"].flatMap((memberId, owner) => ["現金", "証券"].map((type, index) => ({
  id: `account_${owner}_${index}`, memberId, name: `確認用口座${owner + 1}・${type}`, type, balance: 2300000,
  asOfDate: "2026-11-19", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-19T00:00:00Z"
})));
state.assetSnapshots = Array.from({ length: 12 }, (_, index) => state.assetAccounts.map((account) => ({
  id: `snapshot_${index}_${account.id}`, accountId: account.id, balance: 2200000 + index * 10000,
  recordedDate: `2026-11-${String(index + 1).padStart(2, "0")}`, recordedAt: `2026-11-${String(index + 1).padStart(2, "0")}T12:00:00Z`,
  totalBalance: 8800000 + index * 40000, typeBalances: { 現金: 4400000 + index * 20000, 証券: 4400000 + index * 20000 }
}))).flat();
storage.save(state);
const server = createServer(storage);
let browser;
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
  const errors = [];
  for (const colorScheme of ["light", "dark"]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator("[data-view='assets']").last().click();
    await page.locator(".asset-summary + .asset-list").waitFor();
    for (const width of [320, 375, 390, 430, 768, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const view of ["assets", "reports", "home", "expenses", "salary", "history", "settings", "recurring", "memo", "offline-expense"]) {
        await page.evaluate((target) => {
          const button = document.createElement("button");
          button.dataset.view = target;
          document.body.append(button);
          button.click();
          button.remove();
        }, view);
        const size = await page.evaluate(() => ({ width: innerWidth, document: document.documentElement.scrollWidth }));
        assert.ok(size.width <= width + 1 && size.document <= width + 1, `${colorScheme}/${width}/${view}: ${JSON.stringify(size)}`);
        if (view === "assets") {
          assert.equal(await page.locator(".asset-summary + .asset-list").count(), 1, "資産の内訳の次に登録一覧を表示する");
          assert.equal(await page.getByRole("heading", { name: "資産総額の更新履歴" }).count(), 0);
        }
        if (view === "home") {
          assert.equal(await page.locator(".home-asset-trend .asset-line-point.is-latest").count(), 1, "ホームには最新の資産推移が表示される");
        }
        if (view === "reports") {
          const scroll = page.locator(".chart-scroll");
          const result = await scroll.evaluate((element) => {
            const card = element.closest(".card").getBoundingClientRect();
            const rect = element.getBoundingClientRect();
            element.scrollLeft = element.scrollWidth;
            const chart = element.firstElementChild;
            const last = chart.lastElementChild.getBoundingClientRect();
            return { inside: rect.left >= card.left && rect.right <= card.right, reachable: last.right <= rect.right + 1, scrollable: element.scrollWidth > element.clientWidth, end: element.scrollLeft };
          });
          assert.ok(result.inside && result.reachable, `${colorScheme}/${width}/${view}: ${JSON.stringify(result)}`);
          if (width <= 430) assert.ok(result.scrollable && result.end > 0, "スマホで最後の履歴まで横スクロールできる");
        }
      }
    }
    await context.close();
  }
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await mobile.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  const url = `http://127.0.0.1:${server.address().port}`;
  await page.goto(url);
  await page.waitForFunction(() => navigator.serviceWorker.controller && localStorage.getItem("futari-kakeibo:offline-expense-options"));
  await mobile.setOffline(true);
  await page.reload();
  await page.getByRole("button", { name: "支出を入力する" }).click();
  const form = page.locator("#expense-form");
  await form.locator("[name=amount]").fill("1234");
  await form.locator("[name=paymentDate]").fill("2026-11-17");
  await form.locator("[name=targetMonth]").fill("2026-11");
  await form.locator("[name=categoryId]").selectOption("category_5");
  await form.locator("[name=description]").fill("圏外登録の確認");
  await form.getByRole("button", { name: "端末に保存する" }).click();
  const outbox = page.locator("[data-expense-outbox]");
  await outbox.getByText("未送信の支出 1件").waitFor();
  await page.close();
  const reopened = await mobile.newPage();
  reopened.on("pageerror", (error) => errors.push(error.message));
  await reopened.goto(url);
  await reopened.locator("[data-expense-outbox]").getByText("圏外登録の確認", { exact: false }).waitFor();
  assert.equal(storage.read().state.expenses.filter((item) => item.description === "圏外登録の確認").length, 0);
  await mobile.setOffline(false);
  await reopened.getByText("1件の支出を送信しました").waitFor({ state: "visible" });
  await reopened.locator("[data-expense-outbox]").getByText("未送信の支出 1件").waitFor({ state: "hidden" });
  const synced = storage.read().state.expenses.filter((item) => item.description === "圏外登録の確認");
  assert.equal(synced.length, 1);
  assert.equal(synced[0].amount, 1234);
  await mobile.close();

  assert.deepEqual(errors, []);
  console.log("PASS: 10画面 × 6幅 × 明暗2テーマ。圏外での支出入力、開き直し、再接続後の自動送信を確認。");
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  storage.db.close();
  await rm(directory, { recursive: true, force: true });
}
