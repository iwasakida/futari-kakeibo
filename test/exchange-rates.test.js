import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BUILTIN_RATES, createRateProvider } from "../scripts/exchange-rates.js";
import { createServer } from "../scripts/server.js";
import { openStateDatabase } from "../scripts/state-db.js";

const okResponse = (rates) => ({ ok: true, json: async () => ({ result: "success", time_last_update_utc: "Mon, 16 Nov 2026 00:02:31 +0000", rates }) });

test("概算レートは1円あたりの値を「1通貨＝何円」に直し、保存して半日は取り直さない", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-rates-"));
  const file = join(directory, "exchange-rates.json");
  let calls = 0;
  let clock = Date.parse("2026-11-16T09:00:00Z");
  const provider = createRateProvider({ file, now: () => clock, fetchImpl: async () => { calls += 1; return okResponse({ USD: 1 / 160, THB: 1 / 4.7 }); } });
  const first = await provider.get();
  assert.equal(first.rates.USD, 160);
  assert.equal(first.rates.THB, 4.7);
  assert.equal(first.rates.EUR, BUILTIN_RATES.EUR, "取れなかった通貨は目安の表で補う");
  assert.equal(first.source, "open.er-api.com");
  await provider.get();
  assert.equal(calls, 1, "半日以内は取り直さない");
  clock += 13 * 60 * 60 * 1000;
  await provider.get();
  assert.equal(calls, 2);
  assert.equal(JSON.parse(await readFile(file, "utf8")).rates.USD, 160, "ファイルに保存する");

  // 再起動後に通信できなくても、保存した値を使う
  const offline = createRateProvider({ file, now: () => clock + 24 * 60 * 60 * 1000, fetchImpl: async () => { throw new Error("offline"); } });
  assert.equal((await offline.get()).rates.USD, 160);
  // 何もなければ目安の表
  let failures = 0;
  const empty = createRateProvider({ now: () => clock, fetchImpl: async () => { failures += 1; throw new Error("offline"); } });
  assert.deepEqual([(await empty.get()).source, (await empty.get()).rates.THB], ["builtin", BUILTIN_RATES.THB]);
  assert.equal(failures, 1, "直後は外部サービスへ再試行しない");
  clock += 60_000;
  await empty.get();
  assert.equal(failures, 2);
});

test("サーバーは概算レートを返す", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-rates-api-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage, { rates: createRateProvider({ fetchImpl: async () => okResponse({ USD: 1 / 150 }) }) });
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const body = await fetch(`http://127.0.0.1:${server.address().port}/api/rates`).then((response) => response.json());
  assert.equal(body.rates.USD, 150);
  assert.ok(body.rates.KRW > 0);
});
