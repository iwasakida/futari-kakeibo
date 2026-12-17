import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { memoItemLinks, orderedMemo, parseMemoPaste, positionBetween, replayMemo } from "../js/memo-core.js";
import { openMemoStore } from "../scripts/memo-db.js";
import { createServer } from "../scripts/server.js";
import { openStateDatabase } from "../scripts/state-db.js";

let opCounter = 0;
const op = (fields) => ({ opId: `op_${++opCounter}`, ...fields });
const live = (memo) => {
  const full = memo.changesSince(0);
  return orderedMemo({ sections: new Map(full.sections.map((row) => [row.id, row])), items: new Map(full.items.map((row) => [row.id, row])) });
};
const freshStore = () => openMemoStore(new Database(":memory:"));

test("メモの説明文や括弧からHTTP(S)のURLだけを位置付きで取り出す", () => {
  const first = "https://example.com/product?pid=1234567&from=memo";
  const second = "http://example.org/wiki/Name_(book)#section";
  const text = `商品「${first}」、資料 (${second}). javascript:alert(1) https://?`;
  assert.deepEqual([...memoItemLinks(text)], [first, second].map((label) => ({ label, index: text.indexOf(label) })));
});

test("並び順キーは前後の間に必ず入り、同じ位置への挿入を繰り返しても順序が崩れない", () => {
  const keys = [positionBetween(null, null)];
  for (let index = 0; index < 200; index += 1) {
    const at = index % 3 === 0 ? 0 : index % 3 === 1 ? keys.length : Math.floor(keys.length / 2);
    const key = positionBetween(keys[at - 1] || null, keys[at] || null);
    if (keys[at - 1]) assert.ok(keys[at - 1] < key, `${keys[at - 1]} < ${key}`);
    if (keys[at]) assert.ok(key < keys[at], `${key} < ${keys[at]}`);
    assert.ok(!key.endsWith("0"));
    keys.splice(at, 0, key);
  }
  assert.deepEqual([...keys].sort(), keys);

  // 同じ見出しの末尾へ1,000件続けて追加してもキーが短く保たれ、すべて保存できる
  const memo = freshStore();
  memo.applyOps("phone", [op({ type: "addSection", id: "long", title: "長期リスト", position: "i" })]);
  let tail = null;
  const tailOps = Array.from({ length: 1000 }, (_, index) => {
    tail = positionBetween(tail, null);
    return op({ type: "addItem", id: `item_${index}`, sectionId: "long", text: `項目${index}`, position: tail });
  });
  assert.ok(tail.length <= 8, `1,000件追加後のキー長: ${tail.length} (${tail})`);
  for (let start = 0; start < tailOps.length; start += 200) {
    const batch = memo.applyOps("phone", tailOps.slice(start, start + 200));
    assert.ok(batch.results.every((item) => item.status === "applied"));
  }
  assert.equal(live(memo)[0].items.length, 1000);
  assert.equal(live(memo)[0].items.at(-1).text, "項目999");
});

test("項目の追加・チェック・削除が差分として届き、同じ操作の再送は二重に適用しない", () => {
  const memo = freshStore();
  const start = memo.revision();
  const add = [
    op({ type: "addSection", id: "s1", title: "【買うもの】", position: "i" }),
    op({ type: "addItem", id: "a", sectionId: "s1", text: "浄水器", position: "i" }),
    op({ type: "addItem", id: "b", sectionId: "s1", text: "浴槽ブラシ", position: "r" })
  ];
  const first = memo.applyOps("phone", add);
  assert.deepEqual(first.results.map((result) => result.status), ["applied", "applied", "applied"]);
  const again = memo.applyOps("phone", add);
  assert.ok(again.results.every((result) => result.duplicate));
  assert.equal(live(memo)[0].items.length, 2);

  const changes = memo.changesSince(start + 1);
  assert.equal(changes.full, false);
  assert.deepEqual(changes.items.map((item) => item.id).sort(), ["a", "b"]);

  const checkedAt = memo.revision();
  memo.applyOps("pc", [op({ type: "setChecked", id: "a", checked: true })]);
  const delta = memo.changesSince(checkedAt);
  assert.deepEqual(delta.items.map((item) => [item.id, item.checked]), [["a", true]]);

  memo.applyOps("pc", [op({ type: "deleteItem", id: "b" })]);
  const tombstone = memo.changesSince(checkedAt);
  assert.equal(tombstone.items.find((item) => item.id === "b").deleted, true);
  assert.deepEqual(live(memo)[0].items.map((item) => item.text), ["浄水器"]);
});

test("同じ項目を2人が同時に書き換えると、どちらの本文も消えずに残る", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "s1", title: "【献立】", position: "i" }),
    op({ type: "addItem", id: "tue", sectionId: "s1", text: "火曜", position: "i" }),
    op({ type: "addItem", id: "wed", sectionId: "s1", text: "水曜", position: "r" })
  ]);
  const base = memo.changesSince(0).items.find((item) => item.id === "tue").textRev;

  const b = memo.applyOps("b-phone", [op({ type: "editItem", id: "tue", text: "火曜　生姜焼き", baseRev: base })]);
  assert.equal(b.results[0].status, "applied");
  const a = memo.applyOps("a-phone", [op({ type: "editItem", id: "tue", text: "火曜　カレー", baseRev: base })]);
  assert.equal(a.results[0].status, "conflict");

  const items = live(memo)[0].items.map((item) => item.text);
  assert.deepEqual(items, ["火曜　生姜焼き", "火曜　カレー", "水曜"]);
});

test("同じ端末が続けて書き換えるのは競合にしない", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "s1", title: "", position: "i" }),
    op({ type: "addItem", id: "x", sectionId: "s1", text: "", position: "i" })
  ]);
  // 1回目の応答を受け取る前に2回目を送った（baseRevが古いまま）
  memo.applyOps("phone", [op({ type: "editItem", id: "x", text: "ミート", baseRev: 0 })]);
  const second = memo.applyOps("phone", [op({ type: "editItem", id: "x", text: "ミートパスタ", baseRev: 0 })]);
  assert.equal(second.results[0].status, "applied");
  assert.deepEqual(live(memo)[0].items.map((item) => item.text), ["ミートパスタ"]);
});

test("相手が消した項目や見出しへの入力は失われない", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "s1", title: "【イベント】", position: "i" }),
    op({ type: "addItem", id: "x", sectionId: "s1", text: "ステーキ", position: "i" })
  ]);
  const base = memo.changesSince(0).items[0].textRev;
  memo.applyOps("pc", [op({ type: "deleteItem", id: "x" })]);
  const edit = memo.applyOps("phone", [op({ type: "editItem", id: "x", text: "ステーキマリネ", baseRev: base })]);
  assert.equal(edit.results[0].status, "restored");
  assert.deepEqual(live(memo)[0].items.map((item) => item.text), ["ステーキマリネ"]);

  memo.applyOps("pc", [op({ type: "deleteSection", id: "s1" })]);
  assert.equal(live(memo).length, 0);
  memo.applyOps("phone", [op({ type: "addItem", id: "y", sectionId: "s1", text: "ジェノベーゼ", position: "r" })]);
  const sections = live(memo);
  assert.equal(sections.length, 1);
  assert.deepEqual(sections[0].items.map((item) => item.text), ["ジェノベーゼ"]);
});

test("チェック済みの削除は、送った時点で見ていた項目のうち今もチェック済みのものだけ消す", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "s1", title: "【買うもの】", position: "i" }),
    op({ type: "addItem", id: "a", sectionId: "s1", text: "浄水器", checked: true, position: "a" }),
    op({ type: "addItem", id: "b", sectionId: "s1", text: "スプーン", checked: true, position: "b" })
  ]);
  // 相手が同時に、bのチェックを外し、新しいチェック済み項目cを追加した
  memo.applyOps("pc", [
    op({ type: "setChecked", id: "b", checked: false }),
    op({ type: "addItem", id: "c", sectionId: "s1", text: "ディフューザーの棒", checked: true, position: "c" })
  ]);
  memo.applyOps("phone", [op({ type: "clearChecked", ids: ["a", "b"] })]);
  assert.deepEqual(live(memo)[0].items.map((item) => item.id), ["b", "c"]);
});

test("不正な操作は拒否し、ほかの操作は適用する", () => {
  const memo = freshStore();
  const result = memo.applyOps("phone", [
    op({ type: "addSection", id: "s1", title: "x", position: "i" }),
    op({ type: "addItem", id: "bad id!", sectionId: "s1", text: "x", position: "i" }),
    op({ type: "dropTable", id: "s1" }),
    op({ type: "addItem", id: "ok", sectionId: "s1", text: "改行\nなし", position: "i" })
  ]);
  assert.deepEqual(result.results.map((item) => item.status), ["applied", "rejected", "rejected", "applied"]);
  assert.equal(live(memo)[0].items[0].text, "改行 なし");
  assert.throws(() => memo.applyOps("bad client!", []), /端末ID/);
});

test("未送信の操作を確定済みのメモに重ねて表示できる", () => {
  const confirmed = {
    sections: new Map([["s1", { id: "s1", title: "【献立】", position: "i", deleted: false }]]),
    items: new Map([["a", { id: "a", sectionId: "s1", text: "土曜", checked: false, position: "i", deleted: false, textRev: 1 }]])
  };
  const view = replayMemo(confirmed, [
    { type: "editItem", id: "a", text: "土曜　焼きそば" },
    { type: "addItem", id: "b", sectionId: "s1", text: "日曜", position: "r" },
    { type: "setChecked", id: "a", checked: true }
  ]);
  assert.deepEqual(orderedMemo(view)[0].items.map((item) => [item.text, item.checked]), [["土曜　焼きそば", true], ["日曜", false]]);
  assert.equal(confirmed.items.get("a").text, "土曜", "確定済みのデータは書き換えない");
});

test("iPhoneのメモから貼り付けた文章を見出しとチェック項目に分ける", () => {
  const groups = parseMemoPaste("【買うもの】\n◦ 浄水器\n- [x] 浴槽ブラシ\n\n【献立】\n火曜　生姜焼き\n✓ 水曜　サワラ焼き");
  assert.deepEqual(groups, [
    { heading: "【買うもの】", items: [{ text: "浄水器", checked: false, indent: 0 }, { text: "浴槽ブラシ", checked: true, indent: 0 }] },
    { heading: "【献立】", items: [{ text: "火曜　生姜焼き", checked: false, indent: 0 }, { text: "水曜　サワラ焼き", checked: true, indent: 0 }] }
  ]);
});

test("APIで送った変更が、もう一方の端末へイベントで即座に届く", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "kakeibo-memo-"));
  const storage = openStateDatabase(join(directory, "state.sqlite"), join(directory, "backups"));
  const server = createServer(storage);
  await new Promise((resolve) => server.listen(0, resolve));
  context.after(() => { server.close(); storage.db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const controller = new AbortController();
  context.after(() => controller.abort());
  const stream = await fetch(`${base}/api/memo/events`, { signal: controller.signal });
  assert.equal(stream.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const nextEvent = async (name) => {
    for (;;) {
      const match = buffer.match(new RegExp(`event: ${name}\\ndata: (.+)\\n\\n`));
      if (match) { buffer = buffer.slice(match.index + match[0].length); return JSON.parse(match[1]); }
      const { value, done } = await reader.read();
      if (done) throw new Error("stream closed");
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const hello = await nextEvent("hello");
  assert.equal(hello.revision, 0);

  const longUrl = "https://example.com/hotels/detail/?key=" + "a".repeat(2000);
  const started = Date.now();
  const posted = await fetch(`${base}/api/memo/ops`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: "b-phone", since: 0, ops: [
      { opId: "op_http_1", type: "addSection", id: "s1", title: "【買うもの】", position: "i" },
      { opId: "op_http_2", type: "addItem", id: "a", sectionId: "s1", text: longUrl, position: "i" }
    ] })
  }).then((response) => response.json());
  assert.deepEqual(posted.results.map((result) => result.status), ["applied", "applied"]);
  assert.equal(posted.items[0].text, longUrl);

  const change = await nextEvent("change");
  assert.ok(Date.now() - started < 1000);
  assert.equal(change.from, 0);
  assert.equal(change.revision, posted.revision);
  assert.deepEqual(change.items.map((item) => item.text), [longUrl]);

  const since = await fetch(`${base}/api/memo?since=${posted.revision}`).then((response) => response.json());
  assert.deepEqual({ full: since.full, items: since.items.length }, { full: false, items: 0 });
  const restart = await fetch(`${base}/api/memo?since=0`).then((response) => response.json());
  assert.equal(restart.full, true);
  assert.equal(restart.sections[0].title, "【買うもの】");
  assert.equal(restart.items[0].text, longUrl);
});

test("見出しは中の項目も含めて最近編集したものが上に並ぶ", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "buy", title: "【買うもの】", position: "i" }),
    op({ type: "addItem", id: "a", sectionId: "buy", text: "浄水器", position: "i" }),
    op({ type: "addSection", id: "menu", title: "【献立】", position: "r" }),
    op({ type: "addItem", id: "b", sectionId: "menu", text: "火曜", position: "i" }),
    op({ type: "addSection", id: "party", title: "【イベント】", position: "w" })
  ]);
  assert.deepEqual(live(memo).map((section) => section.id), ["party", "menu", "buy"]);
  memo.applyOps("b-phone", [op({ type: "setChecked", id: "a", checked: true })]);
  assert.deepEqual(live(memo).map((section) => section.id), ["buy", "party", "menu"]);
  const base = memo.changesSince(0).items.find((item) => item.id === "b").textRev;
  const before = memo.revision();
  memo.applyOps("a-phone", [op({ type: "editItem", id: "b", text: "火曜　生姜焼き", baseRev: base })]);
  assert.deepEqual(live(memo).map((section) => section.id), ["menu", "buy", "party"]);
  // 並び順が変わったことは差分で相手にも届く
  assert.deepEqual(memo.changesSince(before).sections.map((section) => section.id), ["menu"]);
});

test("未送信の編集がある見出しは、送信前から一番上に表示する", () => {
  const confirmed = {
    sections: new Map([
      ["old", { id: "old", title: "古い", position: "i", deleted: false, activityRev: 3 }],
      ["new", { id: "new", title: "新しい", position: "r", deleted: false, activityRev: 9 }]
    ]),
    items: new Map([["x", { id: "x", sectionId: "old", text: "うどん", checked: false, position: "i", deleted: false, textRev: 3 }]])
  };
  assert.deepEqual(orderedMemo(replayMemo(confirmed, [])).map((section) => section.id), ["new", "old"]);
  assert.deepEqual(orderedMemo(replayMemo(confirmed, [{ type: "setChecked", id: "x", checked: true }])).map((section) => section.id), ["old", "new"]);
});

test("以前の形式のメモDBにも「最近の編集」を追加し、既存の編集順で並べる", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE memo_meta (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, purged_through INTEGER NOT NULL DEFAULT 0);
    INSERT INTO memo_meta VALUES (1, 5, 0);
    CREATE TABLE memo_sections (id TEXT PRIMARY KEY, title TEXT NOT NULL, position TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
      title_rev INTEGER NOT NULL, title_by TEXT, rev INTEGER NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE memo_items (id TEXT PRIMARY KEY, section_id TEXT NOT NULL, text TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0,
      position TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, text_rev INTEGER NOT NULL, text_by TEXT, rev INTEGER NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO memo_sections VALUES ('a', 'A', 'i', 0, 1, NULL, 1, '2026-11-13T00:00:00Z'), ('b', 'B', 'r', 0, 2, NULL, 2, '2026-11-13T00:00:00Z');
    INSERT INTO memo_items VALUES ('x', 'a', 'うどん', 0, 'i', 0, 5, NULL, 5, '2026-11-13T00:00:00Z');
  `);
  const memo = openMemoStore(db);
  assert.equal(memo.revision(), 6);
  assert.deepEqual(live(memo).map((section) => section.id), ["a", "b"]);
  // 既存の端末は差分取得で新しい並び順の情報を受け取れる
  assert.deepEqual(memo.changesSince(5).sections.map((section) => [section.id, section.activityRev]).sort(), [["a", 5], ["b", 2]]);
});

test("項目に字下げ（段落）を付けられ、相手にも届き、不正な段は拒否する", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "trip", title: "【旅行】", position: "i" }),
    op({ type: "addItem", id: "rome", sectionId: "trip", text: "目的地", position: "a" }),
    op({ type: "addItem", id: "day1", sectionId: "trip", text: "1日目", indent: 1, position: "b" }),
    op({ type: "addItem", id: "tour", sectionId: "trip", text: "旅行", position: "c" })
  ]);
  const before = memo.revision();
  const result = memo.applyOps("b-phone", [
    op({ type: "setIndent", id: "tour", indent: 2 }),
    op({ type: "setIndent", id: "tour", indent: 9 }),
    op({ type: "addItem", id: "bad", sectionId: "trip", text: "x", indent: -1, position: "d" })
  ]);
  assert.deepEqual(result.results.map((item) => item.status), ["applied", "rejected", "rejected"]);
  assert.deepEqual(live(memo)[0].items.map((item) => [item.text, item.indent]), [["目的地", 0], ["1日目", 1], ["旅行", 2]]);
  assert.deepEqual(memo.changesSince(before).items.map((item) => [item.id, item.indent]), [["tour", 2]]);

  // 同時編集で別の行に残すときも、元の行と同じ段にする
  const base = memo.changesSince(0).items.find((item) => item.id === "day1").textRev;
  memo.applyOps("b-phone", [op({ type: "editItem", id: "day1", text: "1日目　公園", baseRev: base })]);
  memo.applyOps("a-phone", [op({ type: "editItem", id: "day1", text: "1日目　美術館", baseRev: base })]);
  assert.deepEqual(live(memo)[0].items.map((item) => [item.text, item.indent]),
    [["目的地", 0], ["1日目　公園", 1], ["1日目　美術館", 1], ["旅行", 2]]);
});

test("字下げの変更は送信前から表示に反映され、貼り付けた行頭の空白は段になる", () => {
  const confirmed = {
    sections: new Map([["s", { id: "s", title: "", position: "i", deleted: false }]]),
    items: new Map([["a", { id: "a", sectionId: "s", text: "1日目", checked: false, position: "i", deleted: false, textRev: 1 }]])
  };
  const view = replayMemo(confirmed, [{ type: "setIndent", id: "a", indent: 1 }]);
  assert.equal(view.items.get("a").indent, 1);
  assert.equal(confirmed.items.get("a").indent, undefined);
  const [group] = parseMemoPaste("目的地\n　・1日目\n　　・旅行\n\t- 2日目\n    ・夜");
  assert.deepEqual(group.items.map((item) => [item.text, item.indent]), [["目的地", 0], ["1日目", 1], ["旅行", 2], ["2日目", 1], ["夜", 2]]);
});

test("ピン留めした見出しは編集順に関係なく先頭に並び、外すと編集順に戻る", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "buy", title: "【買うもの】", position: "i" }),
    op({ type: "addSection", id: "menu", title: "【献立】", position: "r" }),
    op({ type: "addSection", id: "trip", title: "【旅行】", position: "w" })
  ]);
  assert.deepEqual(live(memo).map((section) => section.id), ["trip", "menu", "buy"]);
  const activityBefore = memo.changesSince(0).sections.find((section) => section.id === "buy").activityRev;
  memo.applyOps("b-phone", [op({ type: "setPinned", id: "buy", pinned: true })]);
  assert.deepEqual(live(memo).map((section) => section.id), ["buy", "trip", "menu"]);
  assert.equal(memo.changesSince(0).sections.find((section) => section.id === "buy").activityRev, activityBefore, "ピン留めは編集扱いにしない");
  // ほかの見出しを編集しても、ピン留めが先頭のまま
  memo.applyOps("a-phone", [op({ type: "addItem", id: "x", sectionId: "menu", text: "肉うどん", position: "i" })]);
  assert.deepEqual(live(memo).map((section) => section.id), ["buy", "menu", "trip"]);
  memo.applyOps("b-phone", [op({ type: "setPinned", id: "buy", pinned: false })]);
  assert.deepEqual(live(memo).map((section) => section.id), ["menu", "trip", "buy"]);
  const bad = memo.applyOps("b-phone", [op({ type: "setPinned", id: "buy", pinned: "yes" })]);
  assert.equal(bad.results[0].status, "rejected");
});

test("未送信のピン留めも送信前から先頭に表示する", () => {
  const confirmed = {
    sections: new Map([
      ["a", { id: "a", title: "A", position: "i", deleted: false, activityRev: 9 }],
      ["b", { id: "b", title: "B", position: "r", deleted: false, activityRev: 3 }]
    ]),
    items: new Map()
  };
  assert.deepEqual(orderedMemo(replayMemo(confirmed, [{ type: "setPinned", id: "b", pinned: true }])).map((section) => section.id), ["b", "a"]);
});

test("行ごとに太字と文字色を付けられ、片方だけ変えても他方は保つ", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "s", title: "【買うもの】", position: "i" }),
    op({ type: "addItem", id: "a", sectionId: "s", text: "牛もも肉", position: "i" })
  ]);
  const before = memo.revision();
  memo.applyOps("b-phone", [op({ type: "setStyle", id: "a", bold: true })]);
  memo.applyOps("a-phone", [op({ type: "setStyle", id: "a", color: "red" })]);
  const [item] = live(memo)[0].items;
  assert.deepEqual([item.bold, item.color], [true, "red"], "2人が別々に変えた太字と色の両方が残る");
  assert.deepEqual(memo.changesSince(before).items.map((row) => [row.id, row.bold, row.color]), [["a", true, "red"]]);
  memo.applyOps("b-phone", [op({ type: "setStyle", id: "a", color: "" })]);
  assert.deepEqual([live(memo)[0].items[0].bold, live(memo)[0].items[0].color], [true, ""]);
  const bad = memo.applyOps("b-phone", [
    op({ type: "setStyle", id: "a", color: "pink" }),
    op({ type: "setStyle", id: "a", bold: "yes" }),
    op({ type: "setStyle", id: "a" })
  ]);
  assert.deepEqual(bad.results.map((row) => row.status), ["rejected", "rejected", "rejected"]);
  // 同時編集で別の行に残すときも書式を引き継ぐ
  const base = memo.changesSince(0).items[0].textRev;
  memo.applyOps("b-phone", [op({ type: "editItem", id: "a", text: "牛もも肉 300g", baseRev: base })]);
  memo.applyOps("a-phone", [op({ type: "editItem", id: "a", text: "牛もも肉 500g", baseRev: base })]);
  assert.deepEqual(live(memo)[0].items.map((row) => [row.text, row.bold]), [["牛もも肉 300g", true], ["牛もも肉 500g", true]]);
});

test("太字・色の変更は送信前から表示に反映される", () => {
  const confirmed = {
    sections: new Map([["s", { id: "s", title: "", position: "i", deleted: false }]]),
    items: new Map([["a", { id: "a", sectionId: "s", text: "x", checked: false, position: "i", deleted: false, textRev: 1 }]])
  };
  const view = replayMemo(confirmed, [{ type: "setStyle", id: "a", bold: true }, { type: "setStyle", id: "a", color: "blue" }]);
  assert.deepEqual([view.items.get("a").bold, view.items.get("a").color], [true, "blue"]);
});

test("元に戻す：消した項目や見出し（中の項目ごと）を戻せる", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "s", title: "【買うもの】", position: "i" }),
    op({ type: "addItem", id: "a", sectionId: "s", text: "浄水器", position: "a" }),
    op({ type: "addItem", id: "b", sectionId: "s", text: "浴槽ブラシ", position: "b" }),
    op({ type: "addItem", id: "gone", sectionId: "s", text: "前から消してあった", position: "c" }),
    op({ type: "deleteItem", id: "gone" })
  ]);
  memo.applyOps("phone", [op({ type: "deleteItem", id: "a" })]);
  memo.applyOps("phone", [op({ type: "restoreItem", id: "a" })]);
  assert.deepEqual(live(memo)[0].items.map((item) => item.id), ["a", "b"]);

  memo.applyOps("phone", [op({ type: "deleteSection", id: "s" })]);
  assert.equal(live(memo).length, 0);
  // 見出しを消したときに残っていた項目だけ戻す（前から消してあった項目は戻さない）
  memo.applyOps("phone", [op({ type: "restoreSection", id: "s", itemIds: ["a", "b"] })]);
  assert.deepEqual(live(memo)[0].items.map((item) => item.id), ["a", "b"]);

  // 見出しごと消えた項目を単独で戻すと、見出しも戻る
  memo.applyOps("phone", [op({ type: "deleteSection", id: "s" })]);
  memo.applyOps("phone", [op({ type: "restoreItem", id: "b" })]);
  assert.deepEqual(live(memo).map((section) => [section.id, section.items.map((item) => item.id)]), [["s", ["b"]]]);
  const bad = memo.applyOps("phone", [op({ type: "restoreSection", id: "s", itemIds: "a" }), op({ type: "restoreItem", id: "nope" })]);
  assert.deepEqual(bad.results.map((row) => row.status), ["rejected", "rejected"]);
});

test("戻す操作も送信前から表示に反映される", () => {
  const confirmed = {
    sections: new Map([["s", { id: "s", title: "x", position: "i", deleted: true }]]),
    items: new Map([
      ["a", { id: "a", sectionId: "s", text: "a", checked: false, position: "i", deleted: true, textRev: 1 }],
      ["b", { id: "b", sectionId: "s", text: "b", checked: false, position: "r", deleted: true, textRev: 1 }]
    ])
  };
  const view = replayMemo(confirmed, [{ type: "restoreSection", id: "s", itemIds: ["a"] }]);
  assert.deepEqual(orderedMemo(view).map((section) => section.items.map((item) => item.id)), [["a"]]);
});

test("ピン留めの並べ替えは即時反映され、同期・再起動・本文編集後も維持する", () => {
  const db = new Database(":memory:");
  let memo = openMemoStore(db);
  memo.applyOps("phone", [
    ...["a", "b", "c"].map((id, index) => op({ type: "addSection", id, title: id, position: ["i", "r", "w"][index] })),
    ...["a", "b"].map((id) => op({ type: "setPinned", id, pinned: true }))
  ]);
  const before = memo.changesSince(0);
  const confirmed = { sections: new Map(before.sections.map((row) => [row.id, row])), items: new Map() };
  const move = op({ type: "reorderPinned", ids: ["b", "a"] });
  assert.deepEqual(orderedMemo(replayMemo(confirmed, [move])).map((row) => row.id), ["b", "a", "c"]);
  assert.deepEqual(orderedMemo(confirmed).map((row) => row.id), ["a", "b", "c"], "確定済みのデータを変更しない");
  assert.equal(memo.applyOps("phone", [move]).results[0].status, "applied");
  assert.equal(memo.applyOps("phone", [move]).results[0].status, "applied", "再送できる");
  assert.deepEqual(memo.changesSince(before.revision).sections.map((row) => row.id).sort(), ["a", "b"]);
  memo.applyOps("other", [op({ type: "addItem", id: "x", sectionId: "a", text: "更新", position: "i" })]);
  memo = openMemoStore(db);
  assert.deepEqual(live(memo).map((row) => row.id), ["b", "a", "c"]);
  memo.applyOps("other", [op({ type: "setPinned", id: "c", pinned: true })]);
  assert.deepEqual(live(memo).map((row) => row.id), ["b", "a", "c"], "新しいピン留めは末尾へ追加する");
  for (const ids of [["a", "a"], [], ["missing"], ["a", "c", "bad id"]]) {
    assert.equal(memo.applyOps("phone", [op({ type: "reorderPinned", ids })]).results[0].status, "rejected");
  }
  memo.applyOps("phone", [op({ type: "setPinned", id: "c", pinned: false })]);
  assert.equal(memo.applyOps("phone", [op({ type: "reorderPinned", ids: ["c", "a", "b"] })]).results[0].status, "rejected");
  assert.deepEqual(live(memo).map((row) => row.id), ["b", "a", "c"], "不正な操作で一部だけ並び替えない");
  db.close();
});

test("既存DBのピン留めの表示順を引き継ぎ、差分でも新しい順序を配信する", () => {
  const db = new Database(":memory:");
  let memo = openMemoStore(db);
  memo.applyOps("phone", [
    op({ type: "addSection", id: "a", title: "A", position: "i" }),
    op({ type: "addSection", id: "b", title: "B", position: "r" }),
    op({ type: "setPinned", id: "a", pinned: true }),
    op({ type: "setPinned", id: "b", pinned: true })
  ]);
  const before = memo.changesSince(0).revision;
  db.exec("ALTER TABLE memo_sections DROP COLUMN pinned_order");
  memo = openMemoStore(db);
  assert.deepEqual(live(memo).map((row) => row.id), ["b", "a"]);
  assert.deepEqual(memo.changesSince(before).sections.map((row) => row.pinnedOrder).sort(), [1, 2]);
  db.close();
});

test("ピン留めした見出しを削除し、別の見出しをピン留めしてから戻しても順序番号が重複しない", () => {
  const memo = freshStore();
  memo.applyOps("phone", [
    op({ type: "addSection", id: "a", title: "A", position: "i" }),
    op({ type: "addSection", id: "b", title: "B", position: "j" }),
    op({ type: "setPinned", id: "a", pinned: true }),
    op({ type: "deleteSection", id: "a" }),
    op({ type: "setPinned", id: "b", pinned: true }),
    op({ type: "restoreSection", id: "a", itemIds: [] })
  ]);
  const sections = live(memo);
  assert.deepEqual(sections.map((row) => row.id), ["b", "a"]);
  assert.equal(new Set(sections.map((row) => row.pinnedOrder)).size, 2);
});
