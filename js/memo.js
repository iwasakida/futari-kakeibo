// @ts-check
import {
  cleanItemText, cleanSectionTitle, isPinned, itemColor, itemIndent, memoItemLinks, MEMO_COLORS, MEMO_INDENT_MAX, MEMO_TEXT_LIMIT, MEMO_TITLE_LIMIT, orderedMemo, parseMemoPaste, positionBetween, replayMemo
} from "./memo-core.js";
import { askConfirm } from "./confirm-dialog.js";

const CLIENT_KEY = "futari-kakeibo:memo-client";
const QUEUE_KEY = "futari-kakeibo:memo-queue";
const CACHE_KEY = "futari-kakeibo:memo-cache";
const TEXT_FLUSH_MS = 350;
const RETRY_MS = [1000, 2000, 5000, 10000, 20000];
const POLL_MS = 10000;
const BATCH_LIMIT = 100;
const HISTORY_LIMIT = 100;
const TYPING_GROUP_MS = 1500;
const REORDER_AFTER_AWAY_MS = 5 * 60 * 1000;

const storageGet = (key, fallback) => {
  try { const raw = window.localStorage?.getItem(key); return raw ? JSON.parse(raw) : fallback; }
  catch { return fallback; }
};
const storageSet = (key, value) => {
  try { window.localStorage?.setItem(key, JSON.stringify(value)); } catch { /* 保存できなくても同期は続ける */ }
};

function randomPart() {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return [...bytes].map((byte) => byte.toString(36).padStart(2, "0")).join("").slice(0, 12);
}
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${randomPart()}`;

async function requestJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { cache: "no-store", ...options, signal: controller.signal });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error || `通信に失敗しました（${response.status}）`);
      // @ts-ignore
      error.status = response.status;
      throw error;
    }
    return body;
  } finally { clearTimeout(timer); }
}

const icon = (path) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const CHECK_ICON = icon('<path d="m7 12.5 3.2 3.2L17 9"/>');
const PLUS_ICON = icon('<path d="M12 5v14M5 12h14"/>');
const INDENT_ICON = icon('<path d="M4 6h16M10 12h10M10 18h10"/><path d="m4 10 3 2-3 2"/>');
const OUTDENT_ICON = icon('<path d="M4 6h16M10 12h10M10 18h10"/><path d="m7 10-3 2 3 2"/>');
const COLOR_LABELS = { "": "標準", red: "赤", orange: "オレンジ", green: "緑", blue: "青", purple: "紫" };
const UNDO_ICON = icon('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>');
const REDO_ICON = icon('<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>');
const PIN_ICON = icon('<path d="M9 4h6l-1 6 3 3H7l3-3-1-6Z"/><path d="M12 13v7"/>');
const MORE_ICON = icon('<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>');
const EDIT_ICON = icon('<path d="m14 6 4 4M4 20l4-.8L20 7l-4-4L4.8 15z"/>');

/**
 * 共有メモ画面。サーバー確定分（confirmed）に未送信の操作（queue）を重ねて表示し、
 * 操作は端末内に保存してから送るため、通信が切れても入力は失われない。
 * @param {{ toast: (message: string) => void }} options
 */
export function createMemo({ toast }) {
  let clientId = storageGet(CLIENT_KEY, null);
  if (typeof clientId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) {
    clientId = newId("device");
    storageSet(CLIENT_KEY, clientId);
  }
  const confirmed = { sections: new Map(), items: new Map() };
  let revision = 0;
  let loaded = false;
  /** @type {any[]} */
  const savedQueue = storageGet(QUEUE_KEY, []);
  let queue = Array.isArray(savedQueue) ? savedQueue : [];
  let sending = 0;
  let flushTimer = null;
  let retryIndex = 0;
  let sendFailed = false;
  let cacheTimer = null;
  let connection = "connecting";
  let memoReachable = null;
  let fetchingLatest = false;
  /** @type {EventSource | null} */
  let events = null;
  let hiddenAt = 0;
  let composingId = null;
  let started = false;
  let view = replayMemo(confirmed, queue);

  const cache = storageGet(CACHE_KEY, null);
  if (cache && Number.isInteger(cache.revision)) {
    revision = cache.revision;
    for (const row of cache.sections || []) confirmed.sections.set(row.id, row);
    for (const row of cache.items || []) confirmed.items.set(row.id, row);
    loaded = true;
  }

  const el = document.createElement("div");
  el.className = "memo-page";
  el.innerHTML = `
    <div class="page-heading memo-heading">
      <div><h1>共有メモ</h1></div>
      <div class="memo-heading-tools">
        <button type="button" class="memo-history" data-memo-undo title="元に戻す（⌘Z / Ctrl+Z）" disabled>${UNDO_ICON}<span>元に戻す</span></button>
        <button type="button" class="memo-history" data-memo-redo aria-label="やり直す" title="やり直す（⇧⌘Z / Ctrl+Y）" disabled>${REDO_ICON}</button>
        <span class="memo-sync" role="status" aria-live="polite"><i aria-hidden="true"></i><span></span></span>
      </div>
    </div>
    <nav class="memo-outline card" aria-label="見出し一覧" hidden>
      <h2>見出し一覧</h2>
      <ul class="memo-outline-list"></ul>
    </nav>
    <div class="memo-content">
      <button type="button" class="memo-add-section" data-memo-action="add-section">${PLUS_ICON}<span>見出しを追加</span></button>
      <div class="memo-sections"></div>
      <div class="memo-empty card" hidden>
        <h2>まだメモがありません</h2>
        <p class="muted">見出しごとに、買うものや献立をチェックリストで書けます。ふたりの変更はすぐに相手の画面へ反映されます。</p>
        <div class="memo-empty-actions">
          <button type="button" class="primary" data-memo-action="starter">買うもの・献立で始める</button>
          <button type="button" class="secondary" data-memo-action="add-section">見出しを追加</button>
        </div>
        <details class="memo-import">
          <summary>iPhoneのメモから取り込む</summary>
          <p class="muted">メモの内容をすべて選択してコピーし、下に貼り付けてください。【】の行は見出しになります。</p>
          <textarea rows="6" aria-label="取り込むテキスト" data-memo-import-text></textarea>
          <button type="button" class="secondary compact" data-memo-action="import">取り込む</button>
        </details>
      </div>
    </div>
    <div class="memo-toolbar" role="toolbar" aria-label="項目の書式" hidden>
      <div class="memo-palette" role="group" aria-label="文字の色" hidden>
        ${["", ...MEMO_COLORS].map((color) => `<button type="button" data-memo-color="${color}" aria-label="${COLOR_LABELS[color]}" aria-pressed="false"><span class="memo-swatch" data-color="${color}"></span></button>`).join("")}
      </div>
      <div class="memo-toolbar-row">
        <button type="button" class="memo-tool-bold" data-memo-bold aria-label="太字" aria-pressed="false"><b>B</b></button>
        <button type="button" class="memo-tool-color" data-memo-palette aria-label="文字の色" aria-expanded="false"><span class="memo-swatch"></span><span>色</span></button>
        <span class="memo-toolbar-gap"></span>
        <button type="button" class="memo-tool-icon" data-memo-undo aria-label="元に戻す" title="元に戻す" disabled>${UNDO_ICON}</button>
        <button type="button" class="memo-tool-icon" data-memo-indent="-1" aria-label="字下げを戻す" title="字下げを戻す">${OUTDENT_ICON}</button>
        <button type="button" class="memo-tool-icon" data-memo-indent="1" aria-label="字下げする" title="字下げする">${INDENT_ICON}</button>
      </div>
    </div>`;
  const outline = /** @type {HTMLElement} */ (el.querySelector(".memo-outline"));
  const outlineList = /** @type {HTMLUListElement} */ (el.querySelector(".memo-outline-list"));
  const sectionsEl = /** @type {HTMLElement} */ (el.querySelector(".memo-sections"));
  const emptyEl = /** @type {HTMLElement} */ (el.querySelector(".memo-empty"));
  const addSectionButton = /** @type {HTMLElement} */ (el.querySelector(".memo-add-section"));
  const syncEl = /** @type {HTMLElement} */ (el.querySelector(".memo-sync"));
  const toolbar = /** @type {HTMLElement} */ (el.querySelector(".memo-toolbar"));
  const palette = /** @type {HTMLElement} */ (el.querySelector(".memo-palette"));

  let editingItemId = null;
  /** @type {string[] | null} 今表示している見出しの並び（nullなら次の表示で最近編集した順に並べ直す） */
  let shownOrder = null;
  /** @type {Map<string, HTMLElement>} */
  const sectionNodes = new Map();
  /** @type {Map<string, HTMLLIElement>} */
  const outlineEntries = new Map();
  /** @type {Map<string, HTMLElement>} */
  const itemNodes = new Map();

  // ---------- 状態 ----------

  const persistQueue = () => storageSet(QUEUE_KEY, queue);
  const persistCache = () => {
    clearTimeout(cacheTimer);
    cacheTimer = setTimeout(() => storageSet(CACHE_KEY, {
      revision, sections: [...confirmed.sections.values()].filter((row) => !row.deleted),
      items: [...confirmed.items.values()].filter((row) => !row.deleted)
    }), 800);
  };

  function applyChanges(changes) {
    if (!changes || !Number.isInteger(changes.revision)) return;
    if (changes.full) {
      confirmed.sections.clear();
      confirmed.items.clear();
    }
    for (const row of changes.sections || []) {
      const current = confirmed.sections.get(row.id);
      if (!current || changes.full || !(current.rev >= row.rev)) confirmed.sections.set(row.id, row);
    }
    for (const row of changes.items || []) {
      const current = confirmed.items.get(row.id);
      if (!current || changes.full || !(current.rev >= row.rev)) confirmed.items.set(row.id, row);
    }
    revision = changes.full ? changes.revision : Math.max(revision, changes.revision);
    loaded = true;
    persistCache();
  }

  function refresh() {
    view = replayMemo(confirmed, queue);
    renderMemo();
  }

  const pendingText = (id) => queue.slice(sending).some((op) => op.id === id && (op.type === "editItem" || op.type === "addItem" || op.type === "renameSection" || op.type === "addSection"));

  // ---------- 元に戻す・やり直す ----------
  // この端末で行った操作を、操作の直前の状態から作った「逆の操作」と一緒に覚えておく。
  // 戻すときも通常の編集として送るので、相手の画面にも反映され、相手の変更は消さない。

  /** @type {{ undo: any[], redo: any[] }[]} */
  const undoStack = [];
  /** @type {{ undo: any[], redo: any[] }[]} */
  const redoStack = [];
  /** @type {{ undo: any[], redo: any[] } | null} 1回のタップ・キー操作で送った操作をまとめる */
  let recording = null;
  let replaying = false;
  let silent = 0;
  /** @type {{ kind: "item" | "title", id: string, before: string, timer: any } | null} */
  let typing = null;

  const textOp = (kind, id, value) => kind === "item" ? { type: "editItem", id, text: value } : { type: "renameSection", id, title: value };
  const currentText = (kind, id) => kind === "item" ? view.items.get(id)?.text : view.sections.get(id)?.title;

  function inverseOf(op) {
    const item = view.items.get(op.id);
    const section = view.sections.get(op.id);
    switch (op.type) {
      case "addSection": return [{ type: "deleteSection", id: op.id }];
      case "renameSection": return section ? [textOp("title", op.id, section.title)] : [];
      case "deleteSection": return [{ type: "restoreSection", id: op.id, itemIds: (sectionOf(op.id)?.items || []).map((row) => row.id) }];
      case "addItem": return [{ type: "deleteItem", id: op.id }];
      case "editItem": return item ? [textOp("item", op.id, item.text)] : [];
      case "setChecked": return item ? [{ type: "setChecked", id: op.id, checked: item.checked }] : [];
      case "setIndent": return item ? [{ type: "setIndent", id: op.id, indent: itemIndent(item) }] : [];
      case "setStyle": {
        if (!item) return [];
        const back = { type: "setStyle", id: op.id };
        if (op.bold !== undefined) back.bold = Boolean(item.bold);
        if (op.color !== undefined) back.color = itemColor(item);
        return [back];
      }
      case "reorderPinned": return [{ type: "reorderPinned", ids: sectionRows().filter(isPinned).map((row) => row.id) }];
      case "setPinned": return section ? [{ type: "setPinned", id: op.id, pinned: isPinned(section) }] : [];
      case "deleteItem": return [{ type: "restoreItem", id: op.id }];
      case "clearChecked": return op.ids.filter((id) => view.items.get(id)?.checked).map((id) => ({ type: "restoreItem", id }));
      default: return [];
    }
  }

  const redoOf = (op) => {
    const { opId: _opId, baseRev: _baseRev, ...rest } = op;
    // 戻した追加をやり直すときは、消えた項目を戻す
    return op.type === "addItem" ? { type: "restoreItem", id: op.id } : rest;
  };

  function pushHistory(entry) {
    undoStack.push(entry);
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
    redoStack.length = 0;
    updateHistoryButtons();
  }

  function record(undo, redo) {
    if (replaying || silent || !undo.length) return;
    if (!recording) {
      closeTyping();
      recording = { undo: [], redo: [] };
      queueMicrotask(() => {
        const entry = recording;
        recording = null;
        if (entry?.undo.length) pushHistory(entry);
      });
    }
    recording.undo.unshift(...undo);
    recording.redo.push(...redo);
  }

  // 文字入力は1行ごとにまとめ、少し手を止めるか別の行へ移ったら1回分として覚える
  function noteTyping(kind, id) {
    if (replaying || silent) return;
    if (typing && (typing.kind !== kind || typing.id !== id)) closeTyping();
    if (!typing) {
      const before = currentText(kind, id);
      if (before === undefined) return;
      typing = { kind, id, before, timer: null };
    }
    clearTimeout(typing.timer);
    typing.timer = setTimeout(closeTyping, TYPING_GROUP_MS);
  }

  function closeTyping() {
    if (!typing) return;
    const done = typing;
    typing = null;
    clearTimeout(done.timer);
    const after = currentText(done.kind, done.id);
    if (after !== undefined && after !== done.before) {
      pushHistory({ undo: [textOp(done.kind, done.id, done.before)], redo: [textOp(done.kind, done.id, after)] });
    }
  }

  function applyHistory(ops) {
    replaying = true;
    try {
      for (const op of ops) {
        const next = { ...op };
        if (next.type === "editItem") next.baseRev = confirmed.items.get(next.id)?.textRev ?? 0;
        enqueue(next);
        // 入力中の欄も、戻した内容に書き換える
        const field = next.type === "editItem" ? itemNodes.get(next.id)?.querySelector(".memo-text")
          : next.type === "renameSection" ? sectionNodes.get(next.id)?.querySelector(".memo-section-title") : null;
        if (field && document.activeElement === field) {
          const value = next.type === "editItem" ? next.text : next.title;
          /** @type {HTMLInputElement} */ (field).value = value;
          /** @type {HTMLInputElement} */ (field).setSelectionRange(value.length, value.length);
          if (field instanceof HTMLTextAreaElement) autosize(field);
        }
      }
    } finally { replaying = false; }
  }

  function undo() {
    closeTyping();
    const entry = undoStack.pop();
    if (!entry) { toast("元に戻せる操作はありません"); return; }
    applyHistory(entry.undo);
    redoStack.push(entry);
    updateHistoryButtons();
    toast("元に戻しました");
  }

  function redo() {
    closeTyping();
    const entry = redoStack.pop();
    if (!entry) { toast("やり直せる操作はありません"); return; }
    applyHistory(entry.redo);
    undoStack.push(entry);
    updateHistoryButtons();
    toast("やり直しました");
  }

  function updateHistoryButtons() {
    for (const button of el.querySelectorAll("[data-memo-undo]")) /** @type {HTMLButtonElement} */ (button).disabled = !undoStack.length && !typing;
    for (const button of el.querySelectorAll("[data-memo-redo]")) /** @type {HTMLButtonElement} */ (button).disabled = !redoStack.length;
  }

  function enqueue(op, delay = 0) {
    record(inverseOf(op), [redoOf(op)]);
    queue.push({ ...op, opId: newId("op") });
    persistQueue();
    refresh();
    scheduleFlush(delay);
  }

  // 入力中は1文字ごとに操作を増やさず、未送信の最後の操作へまとめる
  function setItemText(id, text, typed = false) {
    const clean = cleanItemText(text);
    if (typed) { noteTyping("item", id); updateHistoryButtons(); }
    else if (view.items.get(id) && view.items.get(id).text !== clean) record([textOp("item", id, view.items.get(id).text)], [textOp("item", id, clean)]);
    for (let index = queue.length - 1; index >= sending; index -= 1) {
      const op = queue[index];
      if (op.id === id && (op.type === "addItem" || op.type === "editItem")) {
        op.text = clean;
        persistQueue();
        view = replayMemo(confirmed, queue);
        updateSync();
        scheduleFlush(TEXT_FLUSH_MS);
        return;
      }
      if (op.id === id && op.type === "deleteItem") break;
    }
    const current = view.items.get(id);
    if (!current || current.text === clean) return;
    queue.push({ type: "editItem", id, text: clean, baseRev: confirmed.items.get(id)?.textRev ?? 0, opId: newId("op") });
    persistQueue();
    view = replayMemo(confirmed, queue);
    updateSync();
    scheduleFlush(TEXT_FLUSH_MS);
  }

  function setSectionTitle(id, title, typed = false) {
    const clean = cleanSectionTitle(title);
    updateOutlineTitle(id, clean);
    if (typed) { noteTyping("title", id); updateHistoryButtons(); }
    else if (view.sections.get(id) && view.sections.get(id).title !== clean) record([textOp("title", id, view.sections.get(id).title)], [textOp("title", id, clean)]);
    for (let index = queue.length - 1; index >= sending; index -= 1) {
      const op = queue[index];
      if (op.id === id && (op.type === "addSection" || op.type === "renameSection")) {
        op.title = clean;
        persistQueue();
        view = replayMemo(confirmed, queue);
        updateSync();
        scheduleFlush(TEXT_FLUSH_MS);
        return;
      }
    }
    if (view.sections.get(id)?.title === clean) return;
    queue.push({ type: "renameSection", id, title: clean, opId: newId("op") });
    persistQueue();
    view = replayMemo(confirmed, queue);
    updateSync();
    scheduleFlush(TEXT_FLUSH_MS);
  }

  // ---------- 通信 ----------

  function scheduleFlush(delay = 0) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, delay);
  }

  async function flush() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (sending || !queue.length) return;
    sending = Math.min(queue.length, BATCH_LIMIT);
    const ops = queue.slice(0, sending);
    updateSync();
    try {
      const body = await requestJson("/api/memo/ops", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, since: revision, ops })
      });
      queue.splice(0, sending);
      sending = 0;
      retryIndex = 0;
      sendFailed = false;
      memoReachable = true;
      persistQueue();
      const typingIn = /** @type {HTMLElement | null} */ (document.activeElement)?.closest?.(".memo-item")?.dataset.itemId || null;
      applyChanges(body);
      refresh();
      for (const result of body.results || []) {
        // 自分の本文が別の行へ移ったときは、入力を続けられるようカーソルも移す
        const sent = ops.find((op) => op.opId === result.opId);
        if (result.status === "conflict" && result.itemId && sent?.id === typingIn && !pendingText(typingIn)) focusItem(result.itemId);
        if (result.status === "conflict" || result.status === "restored") toast(result.message);
        if (result.status === "rejected" && !result.duplicate) toast(`メモの一部を保存できませんでした：${result.message}`);
      }
      if (queue.length) scheduleFlush(0);
    } catch (error) {
      const sentCount = sending;
      sending = 0;
      // @ts-ignore
      if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        // 送り直しても受け付けられない操作は捨て、最新を取り直す
        queue.splice(0, sentCount);
        persistQueue();
        toast(`メモを保存できませんでした：${error.message}`);
        fetchLatest();
        refresh();
        return;
      }
      sendFailed = true;
      updateSync();
      scheduleFlush(RETRY_MS[Math.min(retryIndex, RETRY_MS.length - 1)]);
      retryIndex += 1;
    }
  }

  async function fetchLatest() {
    if (fetchingLatest) return;
    fetchingLatest = true;
    try {
      const body = await requestJson(`/api/memo?since=${loaded ? revision : 0}`);
      if (!Number.isInteger(body.revision)) throw new Error("メモの応答を確認できませんでした");
      memoReachable = true;
      applyChanges(body);
      refresh();
    } catch {
      memoReachable = false;
      updateSync();
    } finally { fetchingLatest = false; }
  }

  function handleChange(data) {
    if (!data || !Number.isInteger(data.revision) || data.revision <= revision) return;
    if (loaded && Number.isInteger(data.from) && data.from <= revision) {
      applyChanges({ ...data, full: false });
      refresh();
    } else {
      fetchLatest();
    }
  }

  function setConnection(next) {
    connection = next;
    updateSync();
  }

  function connect() {
    if (typeof window.EventSource !== "function") return;
    events?.close();
    setConnection("connecting");
    events = new EventSource("/api/memo/events");
    events.addEventListener("hello", (event) => {
      setConnection("live");
      retryIndex = 0;
      const data = JSON.parse(/** @type {MessageEvent} */ (event).data || "{}");
      if (data.revision !== revision || !loaded) fetchLatest();
      else { memoReachable = true; updateSync(); }
      if (queue.length) scheduleFlush(0);
    });
    events.addEventListener("change", (event) => handleChange(JSON.parse(/** @type {MessageEvent} */ (event).data || "{}")));
    events.addEventListener("error", () => {
      if (connection === "live") fetchLatest();
      setConnection("connecting");
      if (events?.readyState === EventSource.CLOSED) setTimeout(connect, 5000);
    });
  }

  function resume() {
    const longAway = hiddenAt && Date.now() - hiddenAt > 30000;
    // しばらく離れてから戻ったときは「開き直した」とみなして並べ直す（入力中は除く）
    if (hiddenAt && Date.now() - hiddenAt > REORDER_AFTER_AWAY_MS && !el.contains(document.activeElement)) shownOrder = null;
    hiddenAt = 0;
    if (longAway || !events || events.readyState === EventSource.CLOSED) connect();
    fetchLatest();
    if (queue.length) scheduleFlush(0);
  }

  // ---------- 表示 ----------

  function updateSync() {
    const label = syncEl.querySelector("span");
    const waiting = queue.length;
    let stateName = "live";
    let text = "同期済み";
    if ((memoReachable === false || sendFailed) && waiting) { stateName = "offline"; text = `未送信 ${waiting}件・再送します`; }
    else if (waiting) { stateName = "saving"; text = "保存中"; }
    else if (memoReachable === false) { stateName = "offline"; text = "再接続中"; }
    else if (memoReachable === null) { stateName = "connecting"; text = "接続中"; }
    syncEl.dataset.state = stateName;
    if (label && label.textContent !== text) label.textContent = text;
  }

  function autosize(textarea) {
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }

  function createSectionNode(row) {
    const node = document.createElement("section");
    node.className = "memo-section card";
    node.tabIndex = -1;
    node.dataset.sectionId = row.id;
    node.innerHTML = `
      <div class="memo-section-head">
        <span class="memo-pin" title="ピン留め中" hidden>${PIN_ICON}</span>
        <input class="memo-section-title" type="text" aria-label="見出し" placeholder="見出し" maxlength="${MEMO_TITLE_LIMIT}" enterkeyhint="next" autocomplete="off">
        <details class="memo-menu">
          <summary aria-label="見出しの操作">${MORE_ICON}</summary>
          <div class="memo-menu-panel">
            <button type="button" data-memo-action="toggle-pin">ピン留めする</button>
            <button type="button" data-memo-action="move-pin-up" hidden>上へ移動</button>
            <button type="button" data-memo-action="move-pin-down" hidden>下へ移動</button>
            <button type="button" data-memo-action="clear-checked">チェック済みを削除</button>
            <button type="button" class="memo-danger" data-memo-action="delete-section">見出しを削除</button>
          </div>
        </details>
      </div>
      <ul class="memo-items"></ul>
      <button type="button" class="memo-add-item" data-memo-action="add-item">${PLUS_ICON}<span>項目を追加</span></button>`;
    return node;
  }

  function outlineEntry(section) {
    let entry = outlineEntries.get(section.id);
    if (!entry) {
      entry = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.memoAction = "jump-section";
      button.dataset.sectionId = section.id;
      entry.append(button);
      outlineEntries.set(section.id, entry);
    }
    updateOutlineTitle(section.id, section.title);
    return entry;
  }

  function updateOutlineTitle(id, title) {
    const label = title.trim() || "見出しなし";
    const button = outlineEntries.get(id)?.firstElementChild;
    if (!button || button.textContent === label) return;
    button.textContent = label;
    button.setAttribute("title", label);
    sectionNodes.get(id)?.setAttribute("aria-label", label);
  }

  function createItemNode(row) {
    const node = document.createElement("li");
    node.className = "memo-item";
    node.dataset.itemId = row.id;
    node.innerHTML = `
      <button type="button" class="memo-check" role="checkbox" aria-checked="false" aria-label="完了にする">${CHECK_ICON}</button>
      <div class="memo-item-content">
        <div class="memo-link-text" hidden></div>
        <textarea class="memo-text" rows="1" aria-label="項目" maxlength="${MEMO_TEXT_LIMIT}" enterkeyhint="next" autocomplete="off"></textarea>
        <button type="button" class="memo-edit-link-text" data-memo-action="edit-item" tabindex="-1" aria-label="項目を編集">${EDIT_ICON}</button>
      </div>`;
    return node;
  }

  /** @param {Element} node @param {string} text */
  function renderItemLinks(node, text) {
    const preview = /** @type {HTMLElement} */ (node.querySelector(".memo-link-text"));
    if (preview.dataset.text === text) return;
    preview.dataset.text = text;
    preview.replaceChildren();
    let end = 0;
    for (const { index, label } of memoItemLinks(text)) {
      const link = document.createElement("a");
      link.href = label;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = label;
      preview.append(text.slice(end, index), link);
      end = index + label.length;
    }
    preview.hidden = end === 0;
    if (end) preview.append(text.slice(end));
  }

  // 入力中の欄は、未送信の入力や変換中の文字があれば上書きしない
  function syncField(field, value, id) {
    if (field.value === value) return false;
    const focused = document.activeElement === field;
    if (focused && (composingId === id || pendingText(id))) return false;
    const start = field.selectionStart;
    field.value = value;
    if (focused && start !== null) {
      const caret = Math.min(start, value.length);
      field.setSelectionRange(caret, caret);
    }
    return true;
  }

  // 必要な要素だけを動かす（入力中の欄を動かすとキーボードが閉じるため）。
  // 末尾に残る要素は別の見出しへ移る項目で、その見出しを並べるときに移動する。
  function placeChildren(container, nodes) {
    nodes.forEach((node, index) => {
      if (container.children[index] !== node) container.insertBefore(node, container.children[index] || null);
    });
  }

  function renderMemo() {
    const active = /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (el.contains(document.activeElement) ? document.activeElement : null);
    const selection = active && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;
    let sections = orderedMemo(view);
    // 見出しの並びは、メモを開いたときに「最近編集した順」で決め、見ている間は動かさない
    // （編集のたびに上へ動くと見失うため）。開いている間に増えた見出しだけ一番上に出す
    if (shownOrder) {
      const rank = new Map(shownOrder.map((id, index) => [id, index]));
      // ピン留めの順序は同期された指定順を使い、それ以外は閲覧中の順序を保つ
      sections = [...sections].sort((left, right) => Number(isPinned(right)) - Number(isPinned(left))
        || (isPinned(left) && isPinned(right) ? 0 : (rank.get(left.id) ?? -1) - (rank.get(right.id) ?? -1)));
    }
    shownOrder = sections.map((section) => section.id);
    const liveSections = new Set(sections.map((section) => section.id));
    const liveItems = new Set(sections.flatMap((section) => section.items.map((item) => item.id)));
    for (const [id, node] of sectionNodes) {
      if (liveSections.has(id)) continue;
      node.remove();
      sectionNodes.delete(id);
      outlineEntries.get(id)?.remove();
      outlineEntries.delete(id);
    }
    for (const [id, node] of itemNodes) if (!liveItems.has(id)) { node.remove(); itemNodes.delete(id); }

    const pinned = sections.filter(isPinned);
    const sectionList = sections.map((section) => {
      let node = sectionNodes.get(section.id);
      if (!node) { node = createSectionNode(section); sectionNodes.set(section.id, node); }
      const title = /** @type {HTMLInputElement} */ (node.querySelector(".memo-section-title"));
      syncField(title, section.title, section.id);
      node.classList.toggle("is-pinned", isPinned(section));
      /** @type {HTMLElement} */ (node.querySelector(".memo-pin")).hidden = !isPinned(section);
      /** @type {HTMLElement} */ (node.querySelector('[data-memo-action="toggle-pin"]')).textContent = isPinned(section) ? "ピン留めを外す" : "ピン留めする";
      for (const [name, edge] of [["move-pin-up", pinned[0]], ["move-pin-down", pinned.at(-1)]]) {
        const button = /** @type {HTMLButtonElement} */ (node.querySelector(`[data-memo-action="${name}"]`));
        button.hidden = !isPinned(section);
        button.disabled = edge?.id === section.id;
      }
      const clearButton = /** @type {HTMLButtonElement} */ (node.querySelector('[data-memo-action="clear-checked"]'));
      const checkedCount = section.items.filter((item) => item.checked).length;
      clearButton.disabled = !checkedCount;
      clearButton.textContent = checkedCount ? `チェック済みを削除（${checkedCount}件）` : "チェック済みを削除";
      const list = /** @type {HTMLElement} */ (node.querySelector(".memo-items"));
      const itemList = section.items.map((item) => {
        let itemNode = itemNodes.get(item.id);
        const created = !itemNode;
        if (!itemNode) { itemNode = createItemNode(item); itemNodes.set(item.id, itemNode); }
        itemNode.classList.toggle("is-checked", item.checked);
        itemNode.style.setProperty("--indent", String(itemIndent(item)));
        itemNode.classList.toggle("is-bold", Boolean(item.bold));
        if (itemColor(item)) itemNode.dataset.color = itemColor(item);
        else delete itemNode.dataset.color;
        const check = /** @type {HTMLElement} */ (itemNode.querySelector(".memo-check"));
        check.setAttribute("aria-checked", String(item.checked));
        check.setAttribute("aria-label", item.checked ? "未完了に戻す" : "完了にする");
        const text = /** @type {HTMLTextAreaElement} */ (itemNode.querySelector(".memo-text"));
        if (syncField(text, item.text, item.id) || created) itemNode.dataset.needsSize = "1";
        renderItemLinks(itemNode, item.text);
        return itemNode;
      });
      placeChildren(list, itemList);
      return node;
    });
    placeChildren(sectionsEl, sectionList);
    placeChildren(outlineList, sections.map(outlineEntry));
    outline.hidden = sections.length === 0;

    emptyEl.hidden = !loaded || sections.length > 0;
    addSectionButton.hidden = !loaded || sections.length === 0;
    for (const node of el.querySelectorAll('[data-needs-size="1"]')) {
      const textarea = node.querySelector("textarea");
      if (textarea && textarea.isConnected) autosize(textarea);
      delete /** @type {HTMLElement} */ (node).dataset.needsSize;
    }
    if (active && active.isConnected && document.activeElement !== active) {
      active.focus({ preventScroll: true });
      if (selection && selection[0] !== null) active.setSelectionRange(selection[0], selection[1]);
    }
    updateSync();
    updateToolbar();
  }

  // ---------- 操作 ----------

  const sectionRows = () => orderedMemo(view);
  const sectionOf = (id) => sectionRows().find((section) => section.id === id);

  function focusItem(id, caret = "end") {
    const textarea = /** @type {HTMLTextAreaElement | undefined} */ (itemNodes.get(id)?.querySelector(".memo-text"));
    if (!textarea) return;
    textarea.focus();
    const position = caret === "start" ? 0 : typeof caret === "number" ? Math.min(caret, textarea.value.length) : textarea.value.length;
    textarea.setSelectionRange(position, position);
    itemNodes.get(id)?.scrollIntoView?.({ block: "nearest" });
  }

  function addItem(sectionId, afterId = null, text = "", checked = false, indent = 0) {
    const section = sectionOf(sectionId);
    if (!section) return null;
    const index = afterId ? section.items.findIndex((item) => item.id === afterId) : section.items.length - 1;
    const before = index >= 0 ? section.items[index].position : null;
    const after = section.items[index + 1]?.position || null;
    const id = newId("item");
    enqueue({ type: "addItem", id, sectionId, text: cleanItemText(text), checked, indent: Math.min(MEMO_INDENT_MAX, Math.max(0, indent)), position: positionBetween(before, after) });
    return id;
  }

  function addSection(title = "", afterId = null) {
    const sections = sectionRows();
    const index = afterId ? sections.findIndex((section) => section.id === afterId) : sections.length - 1;
    const before = index >= 0 ? sections[index].position : null;
    const after = sections[index + 1]?.position || null;
    const id = newId("section");
    enqueue({ type: "addSection", id, title: cleanSectionTitle(title), position: positionBetween(before, after) });
    return id;
  }

  function deleteItem(id) {
    enqueue({ type: "deleteItem", id });
  }

  /** 複数行の貼り付けを見出し・項目に分けて追加する */
  function insertGroups(groups, sectionId = null, afterItemId = null) {
    let currentSection = sectionId;
    let lastItem = afterItemId;
    let lastSection = sectionId;
    let added = 0;
    // 見出しは最近編集した順に並ぶので、貼り付けた順に上から並ぶよう後ろの見出しから作る。
    // 貼り付け先の見出しに入る行は最後に追加し、その見出しが一番上に来るようにする
    const [first, ...rest] = groups;
    const intoCurrent = first && first.heading === null && sectionId ? [first] : [];
    const newGroups = (intoCurrent.length ? rest : groups).slice().reverse();
    for (const group of [...newGroups, ...intoCurrent]) {
      if (intoCurrent.includes(group)) { currentSection = sectionId; lastItem = afterItemId; }
      else {
        currentSection = addSection(group.heading || "", lastSection);
        lastSection = currentSection;
        lastItem = null;
      }
      for (const item of group.items) {
        lastItem = addItem(/** @type {string} */ (currentSection), lastItem, item.text, item.checked, item.indent || 0);
        added += 1;
      }
    }
    return { lastItem, added };
  }

  function splitItem(textarea, itemId) {
    const item = view.items.get(itemId);
    if (!item) return;
    const value = textarea.value;
    if (!value.trim()) { textarea.blur(); return; }
    const start = textarea.selectionStart ?? value.length;
    const end = textarea.selectionEnd ?? start;
    // 行の先頭で改行したときは、メモアプリと同じく上に空の行を作ってそこへ移る
    if (start === 0 && end === 0) {
      const section = sectionOf(item.sectionId);
      const index = section ? section.items.findIndex((row) => row.id === itemId) : -1;
      const id = newId("item");
      enqueue({
        type: "addItem", id, sectionId: item.sectionId, text: "", checked: false, indent: itemIndent(item),
        position: positionBetween(index > 0 ? section.items[index - 1].position : null, item.position)
      });
      focusItem(id, "start");
      return;
    }
    const head = value.slice(0, start);
    const tail = value.slice(end);
    if (head !== item.text) {
      textarea.value = head;
      setItemText(itemId, head);
    }
    // 改行で作る行は、今の行と同じ段にする
    const id = addItem(item.sectionId, itemId, tail, false, itemIndent(item));
    if (id) focusItem(id, "start");
  }

  // ↑↓で前後の行（見出しを含む）へ移る。折り返した長い行は、最初・最後の行にいるときだけ移る
  function moveVertical(field, direction) {
    const fields = [...sectionsEl.querySelectorAll(".memo-section-title, .memo-text")];
    const index = fields.indexOf(field);
    const next = /** @type {HTMLInputElement | HTMLTextAreaElement | undefined} */ (fields[index + direction]);
    if (index < 0 || !next) return false;
    const caret = Math.min(field.selectionStart ?? 0, field.selectionEnd ?? 0);
    next.focus();
    const position = Math.min(caret, next.value.length);
    next.setSelectionRange(position, position);
    next.scrollIntoView?.({ block: "nearest" });
    return true;
  }

  function atVerticalEdge(field, direction) {
    if (field.selectionStart !== field.selectionEnd) return false;
    if (field instanceof HTMLInputElement) return true;
    const style = getComputedStyle(field);
    const lineHeight = parseFloat(style.lineHeight) || 22;
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    if (field.scrollHeight - padding <= lineHeight * 1.5) return true;
    return direction < 0 ? field.selectionStart === 0 : field.selectionEnd === field.value.length;
  }

  /** 字下げの段を変える。前の行より2段以上深くはしない */
  function indentLimit(id) {
    const item = view.items.get(id);
    const section = item && sectionOf(item.sectionId);
    if (!section) return 0;
    const index = section.items.findIndex((row) => row.id === id);
    return index > 0 ? Math.min(MEMO_INDENT_MAX, itemIndent(section.items[index - 1]) + 1) : 0;
  }

  function changeIndent(id, delta) {
    const item = view.items.get(id);
    if (!item) return false;
    const next = Math.max(0, Math.min(indentLimit(id), itemIndent(item) + delta));
    if (next === itemIndent(item)) return false;
    enqueue({ type: "setIndent", id, indent: next });
    return true;
  }

  function updateToolbar() {
    const item = editingItemId ? view.items.get(editingItemId) : null;
    toolbar.hidden = !item || item.deleted;
    if (toolbar.hidden) setPalette(false);
    el.classList.toggle("is-editing-item", !toolbar.hidden);
    if (!item) return;
    const outdent = /** @type {HTMLButtonElement} */ (toolbar.querySelector('[data-memo-indent="-1"]'));
    const indent = /** @type {HTMLButtonElement} */ (toolbar.querySelector('[data-memo-indent="1"]'));
    outdent.disabled = itemIndent(item) === 0;
    indent.disabled = itemIndent(item) >= indentLimit(item.id);
    /** @type {HTMLElement} */ (toolbar.querySelector("[data-memo-bold]")).setAttribute("aria-pressed", String(Boolean(item.bold)));
    /** @type {HTMLElement} */ (toolbar.querySelector(".memo-tool-color .memo-swatch")).dataset.color = itemColor(item);
    for (const button of toolbar.querySelectorAll("[data-memo-color]")) {
      button.setAttribute("aria-pressed", String(/** @type {HTMLElement} */ (button).dataset.memoColor === itemColor(item)));
    }
  }

  function setPalette(open) {
    palette.hidden = !open;
    /** @type {HTMLElement} */ (toolbar.querySelector("[data-memo-palette]")).setAttribute("aria-expanded", String(open));
  }

  function toggleBold(id) {
    const item = view.items.get(id);
    if (item) enqueue({ type: "setStyle", id, bold: !item.bold });
  }

  // 字下げバーが入力中の行を隠さないようにする
  function keepAboveToolbar() {
    const field = editingItemId ? itemNodes.get(editingItemId)?.querySelector(".memo-text") : null;
    if (!field || toolbar.hidden) return;
    const limit = toolbar.getBoundingClientRect().top - 8;
    const bottom = field.getBoundingClientRect().bottom;
    if (bottom > limit) window.scrollBy({ top: bottom - limit });
  }

  // ボタンを押しても入力欄からフォーカスを外さない（iPhoneでキーボードが閉じないように）
  const pressTool = (event) => {
    const button = /** @type {HTMLButtonElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("button"));
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "mousedown" || button.disabled || !editingItemId) return;
    if (button.dataset.memoUndo !== undefined) undo();
    else if (button.dataset.memoIndent) changeIndent(editingItemId, Number(button.dataset.memoIndent));
    else if (button.dataset.memoBold !== undefined) toggleBold(editingItemId);
    else if (button.dataset.memoPalette !== undefined) setPalette(palette.hidden);
    else if (button.dataset.memoColor !== undefined) {
      enqueue({ type: "setStyle", id: editingItemId, color: button.dataset.memoColor });
      setPalette(false);
    }
  };
  toolbar.addEventListener("touchstart", pressTool, { passive: false });
  toolbar.addEventListener("mousedown", pressTool);
  toolbar.addEventListener("click", pressTool);

  el.addEventListener("focusin", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    if (!target.matches(".memo-text")) return;
    autosize(/** @type {HTMLTextAreaElement} */ (target));
    editingItemId = /** @type {HTMLElement} */ (target.closest(".memo-item")).dataset.itemId || null;
    updateToolbar();
    setTimeout(keepAboveToolbar, 350);
  });

  el.addEventListener("click", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    const history = target.closest("[data-memo-undo], [data-memo-redo]");
    if (history) {
      event.stopPropagation();
      if (/** @type {HTMLElement} */ (history).dataset.memoUndo !== undefined) undo(); else redo();
      return;
    }
    const check = target.closest(".memo-check");
    const action = /** @type {HTMLElement | null} */ (target.closest("[data-memo-action]"));
    if (!check && !action) return;
    event.stopPropagation();
    if (check) {
      const id = /** @type {HTMLElement} */ (check.closest(".memo-item")).dataset.itemId;
      const item = view.items.get(id);
      if (item) enqueue({ type: "setChecked", id, checked: !item.checked });
      return;
    }
    const sectionNode = /** @type {HTMLElement | null} */ (action?.closest(".memo-section"));
    const sectionId = sectionNode?.dataset.sectionId || "";
    const name = action?.dataset.memoAction;
    action?.closest("details")?.removeAttribute("open");
    if (name === "edit-item") {
      focusItem(/** @type {HTMLElement} */ (action.closest(".memo-item")).dataset.itemId);
    } else if (name === "add-item") {
      const section = sectionOf(sectionId);
      const last = section?.items.at(-1);
      if (last && !last.text.trim()) return focusItem(last.id);
      const id = addItem(sectionId);
      if (id) focusItem(id);
    } else if (name === "add-section") {
      const id = addSection("");
      /** @type {HTMLInputElement | null | undefined} */ (sectionNodes.get(id)?.querySelector(".memo-section-title"))?.focus();
    } else if (name === "jump-section") {
      const section = sectionNodes.get(action.dataset.sectionId || "");
      section?.focus({ preventScroll: true });
      section?.scrollIntoView({ block: "start" });
    } else if (name === "starter") {
      for (const title of ["【献立】", "【買うもの】"]) {
        const id = addSection(title);
        addItem(id);
      }
      const first = sectionRows()[0]?.items[0];
      if (first) focusItem(first.id);
    } else if (name === "import") {
      const field = /** @type {HTMLTextAreaElement} */ (el.querySelector("[data-memo-import-text]"));
      const groups = parseMemoPaste(field.value);
      if (!groups.length) return toast("取り込める行がありません");
      const { added } = insertGroups(groups);
      field.value = "";
      toast(`${added}件を取り込みました`);
    } else if (name === "toggle-pin") {
      const section = sectionOf(sectionId);
      if (!section) return;
      enqueue({ type: "setPinned", id: sectionId, pinned: !isPinned(section) });
      // 動いた見出しを見失わないよう、その位置まで画面を動かす
      sectionNodes.get(sectionId)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      toast(isPinned(section) ? "ピン留めを外しました" : "ピン留めしました");
    } else if (name === "move-pin-up" || name === "move-pin-down") {
      const ids = sectionRows().filter(isPinned).map((row) => row.id);
      const index = ids.indexOf(sectionId);
      const next = index + (name === "move-pin-up" ? -1 : 1);
      if (index < 0 || next < 0 || next >= ids.length) return;
      [ids[index], ids[next]] = [ids[next], ids[index]];
      enqueue({ type: "reorderPinned", ids });
      sectionNodes.get(sectionId)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      toast("ピン留めの順番を変更しました");
    } else if (name === "clear-checked") {
      const ids = (sectionOf(sectionId)?.items || []).filter((item) => item.checked).map((item) => item.id);
      if (ids.length) {
        enqueue({ type: "clearChecked", ids });
        toast(`${ids.length}件を削除しました`);
      }
    } else if (name === "delete-section") {
      const section = sectionOf(sectionId);
      if (!section) return;
      const label = section.title.trim() || "見出しなし";
      askConfirm({ title: `「${label}」を削除しますか？`, description: `中の項目${section.items.length}件も削除されます。相手の画面からも消えます。`, okLabel: "削除する", danger: true })
        .then((ok) => { if (ok) enqueue({ type: "deleteSection", id: sectionId }); });
    }
  });

  el.addEventListener("input", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    if (target.matches(".memo-text")) {
      const textarea = /** @type {HTMLTextAreaElement} */ (target);
      if (textarea.value.includes("\n")) textarea.value = textarea.value.replace(/[\r\n]+/g, " ");
      autosize(textarea);
      // @ts-ignore
      if (event.isComposing) return;
      setItemText(/** @type {HTMLElement} */ (textarea.closest(".memo-item")).dataset.itemId, textarea.value, true);
    } else if (target.matches(".memo-section-title")) {
      // @ts-ignore
      if (event.isComposing) return;
      setSectionTitle(/** @type {HTMLElement} */ (target.closest(".memo-section")).dataset.sectionId, /** @type {HTMLInputElement} */ (target).value, true);
    }
  });

  el.addEventListener("compositionstart", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    composingId = target.closest(".memo-item")?.dataset.itemId || target.closest(".memo-section")?.dataset.sectionId || null;
  });
  el.addEventListener("compositionend", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    composingId = null;
    if (target.matches(".memo-text")) setItemText(/** @type {HTMLElement} */ (target.closest(".memo-item")).dataset.itemId, /** @type {HTMLTextAreaElement} */ (target).value, true);
    if (target.matches(".memo-section-title")) setSectionTitle(/** @type {HTMLElement} */ (target.closest(".memo-section")).dataset.sectionId, /** @type {HTMLInputElement} */ (target).value, true);
  });

  el.addEventListener("keydown", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    const composing = event.isComposing || event.keyCode === 229;
    if (target.matches(".memo-text")) {
      const textarea = /** @type {HTMLTextAreaElement} */ (target);
      const itemId = /** @type {HTMLElement} */ (textarea.closest(".memo-item")).dataset.itemId || "";
      if (event.key === "Enter" && !composing) {
        event.preventDefault();
        splitItem(textarea, itemId);
      } else if (event.key === "Escape" && !composing) {
        textarea.blur();
      } else if (event.key.toLowerCase() === "b" && (event.metaKey || event.ctrlKey) && !composing) {
        event.preventDefault();
        toggleBold(itemId);
      } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !composing && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
        const direction = event.key === "ArrowDown" ? 1 : -1;
        if (atVerticalEdge(textarea, direction) && moveVertical(textarea, direction)) event.preventDefault();
      } else if (event.key === "Tab" && !composing) {
        event.preventDefault();
        changeIndent(itemId, event.shiftKey ? -1 : 1);
      } else if (event.key === "Backspace" && !composing && textarea.selectionStart === 0 && textarea.selectionEnd === 0
        && itemIndent(view.items.get(itemId)) > 0) {
        // 行頭での削除は、まず字下げを1段戻す
        event.preventDefault();
        changeIndent(itemId, -1);
      } else if (event.key === "Backspace" && !composing && textarea.value === "" && textarea.selectionStart === 0) {
        event.preventDefault();
        const item = view.items.get(itemId);
        const section = item && sectionOf(item.sectionId);
        const index = section ? section.items.findIndex((row) => row.id === itemId) : -1;
        const previous = section && index > 0 ? section.items[index - 1] : null;
        deleteItem(itemId);
        if (previous) focusItem(previous.id);
        else /** @type {HTMLInputElement | null | undefined} */ (sectionNodes.get(item?.sectionId || "")?.querySelector(".memo-section-title"))?.focus();
      }
    } else if (target.matches(".memo-section-title") && (event.key === "ArrowDown" || event.key === "ArrowUp") && !composing && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      if (moveVertical(/** @type {HTMLInputElement} */ (target), event.key === "ArrowDown" ? 1 : -1)) event.preventDefault();
    } else if (target.matches(".memo-section-title") && event.key === "Enter" && !composing) {
      event.preventDefault();
      const sectionId = /** @type {HTMLElement} */ (target.closest(".memo-section")).dataset.sectionId || "";
      const first = sectionOf(sectionId)?.items[0];
      if (first) focusItem(first.id);
      else {
        const id = addItem(sectionId);
        if (id) focusItem(id);
      }
    }
  });

  // キー入力イベントを出さない端末でも、改行は「次の項目」として扱う
  el.addEventListener("beforeinput", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    // iPhoneの「シェイクで取り消す」や3本指スワイプも、メモ全体の元に戻す・やり直すとして扱う
    if (target.matches(".memo-text, .memo-section-title") && (event.inputType === "historyUndo" || event.inputType === "historyRedo")) {
      event.preventDefault();
      if (event.inputType === "historyUndo") undo(); else redo();
      return;
    }
    if (!target.matches(".memo-text") || !["insertLineBreak", "insertParagraph"].includes(event.inputType)) return;
    event.preventDefault();
    splitItem(/** @type {HTMLTextAreaElement} */ (target), /** @type {HTMLElement} */ (target.closest(".memo-item")).dataset.itemId || "");
  });

  el.addEventListener("paste", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    if (!target.matches(".memo-text")) return;
    const text = event.clipboardData?.getData("text/plain") || "";
    if (!/[\r\n]/.test(text.trim())) return;
    event.preventDefault();
    const textarea = /** @type {HTMLTextAreaElement} */ (target);
    const itemId = /** @type {HTMLElement} */ (textarea.closest(".memo-item")).dataset.itemId || "";
    const item = view.items.get(itemId);
    if (!item) return;
    const groups = parseMemoPaste(text);
    if (!groups.length) return;
    const lineCount = groups.reduce((sum, group) => sum + group.items.length + (group.heading === null ? 0 : 1), 0);
    // 空の項目に貼ったときは、その項目に1行目を入れる
    if (!textarea.value.trim() && groups[0].heading === null && groups[0].items.length) {
      const first = groups[0].items.shift();
      textarea.value = first?.text || "";
      setItemText(itemId, textarea.value);
      if (first?.checked) enqueue({ type: "setChecked", id: itemId, checked: true });
    }
    const { lastItem } = insertGroups(groups.filter((group) => group.heading !== null || group.items.length), item.sectionId, itemId);
    if (lastItem) focusItem(lastItem);
    toast(`${lineCount}行を貼り付けました`);
  });

  el.addEventListener("focusout", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    setTimeout(() => {
      const active = document.activeElement;
      if (active?.matches?.(".memo-text") && el.contains(active)) return;
      editingItemId = null;
      updateToolbar();
    }, 0);
    if (target.matches(".memo-text, .memo-section-title")) {
      closeTyping();
      if (queue.length) scheduleFlush(0);
    }
    if (!target.matches(".memo-text")) return;
    const itemNode = /** @type {HTMLElement} */ (target.closest(".memo-item"));
    const itemId = itemNode.dataset.itemId || "";
    renderItemLinks(itemNode, view.items.get(itemId)?.text ?? "");
    // 改行で作ったまま何も書かなかった項目は、フォーカスを外したら片付ける
    setTimeout(() => {
      const item = view.items.get(itemId);
      const node = itemNodes.get(itemId);
      if (!item || item.deleted || item.text.trim() || node?.contains(document.activeElement)) return;
      // 別の行へ移っただけなら残す（矢印で行き来したり、上に行を足したりするため）
      if (document.activeElement?.matches?.(".memo-text, .memo-section-title") && el.contains(document.activeElement)) return;
      const section = sectionOf(item.sectionId);
      // 自動の片付けは「元に戻す」の対象にしない
      if (section && section.items.length > 1) {
        silent += 1;
        try { deleteItem(itemId); } finally { silent -= 1; }
      }
    }, 150);
  });

  el.addEventListener("toggle", (event) => {
    const details = /** @type {HTMLDetailsElement} */ (event.target);
    if (!details.matches?.(".memo-menu") || !details.open) return;
    for (const other of el.querySelectorAll(".memo-menu[open]")) if (other !== details) other.removeAttribute("open");
  }, true);

  return {
    element: el,
    start() {
      if (started) return;
      started = true;
      refresh();
      connect();
      fetchLatest();
      if (queue.length) scheduleFlush(0);
      setInterval(() => {
        if (document.hidden) return;
        if (connection !== "live" || memoReachable !== true) fetchLatest();
        if (queue.length && !sending && !flushTimer) scheduleFlush(0);
      }, POLL_MS);
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          hiddenAt = Date.now();
          if (queue.length) flush();
        } else resume();
      });
      // ⌘Z / Ctrl+Z で元に戻す、⇧⌘Z / Ctrl+Y でやり直す（メモ画面を開いているときだけ）
      document.addEventListener("keydown", (event) => {
        if (!el.isConnected || !(event.metaKey || event.ctrlKey) || event.altKey) return;
        if (event.isComposing || event.keyCode === 229) return;
        const key = event.key.toLowerCase();
        const wantsRedo = (key === "z" && event.shiftKey) || (key === "y" && event.ctrlKey && !event.metaKey);
        const wantsUndo = key === "z" && !event.shiftKey;
        if (!wantsUndo && !wantsRedo) return;
        if (document.activeElement?.matches?.("[data-memo-import-text]") || document.querySelector("dialog[open]")) return;
        event.preventDefault();
        if (wantsUndo) undo(); else redo();
      });
      document.addEventListener("click", (event) => {
        for (const menu of el.querySelectorAll(".memo-menu[open]")) {
          if (!menu.contains(/** @type {Node} */ (event.target))) menu.removeAttribute("open");
        }
      }, true);
      window.addEventListener("online", () => { setConnection("connecting"); resume(); });
      window.addEventListener("offline", fetchLatest);
      window.visualViewport?.addEventListener("resize", () => setTimeout(keepAboveToolbar, 50));
      // 入力中に画面を上下にスワイプしたら入力を終えて、普通にスクロールできるようにする
      // （キーボードと書式バーが出たままだとスクロールがガタつくため）。
      // ・指の動きで判断する（素早いドラッグ）。長押しからの文字選択と、書式バーの上は除く
      // ・iPhoneはキーボード表示中に指の動きを細かく伝えないことがあるので、画面が動いた量でも判断する
      const editingNow = () => {
        const active = /** @type {HTMLElement | null} */ (document.activeElement);
        return Boolean(active?.matches?.(".memo-text, .memo-section-title") && el.contains(active));
      };
      const pageTop = () => window.visualViewport?.pageTop ?? window.scrollY;
      const endEditing = () => {
        touch = null;
        /** @type {HTMLElement | null} */ (document.activeElement)?.blur?.();
      };
      let touch = null;
      let touchEndedAt = 0;
      document.addEventListener("touchstart", (event) => {
        const target = /** @type {HTMLElement} */ (event.target);
        touch = editingNow() && event.touches.length === 1 && !toolbar.contains(target)
          ? { x: event.touches[0].clientX, y: event.touches[0].clientY, at: Date.now(), top: pageTop(), down: true } : null;
      }, { passive: true });
      document.addEventListener("touchmove", (event) => {
        if (!touch) return;
        const dx = event.touches[0].clientX - touch.x;
        const dy = event.touches[0].clientY - touch.y;
        if (Math.abs(dy) > 8) touch.moved = true;
        if (Math.abs(dy) < 14 || Math.abs(dy) < Math.abs(dx)) return;
        const field = /** @type {HTMLInputElement | HTMLTextAreaElement} */ (document.activeElement);
        const selecting = field.selectionStart !== field.selectionEnd || Date.now() - touch.at > 450;
        if (!selecting) endEditing();
      }, { passive: true });
      document.addEventListener("touchend", () => {
        if (touch) touch.down = false;
        touchEndedAt = Date.now();
      }, { passive: true });
      const onScroll = () => {
        // 指を置いている間か、離した直後の慣性スクロールで30px以上動いたら入力を終える
        // タップで別の行に移ったときの自動スクロールでは終えない（指が動いたときだけ）
        if (!touch || !touch.moved || !editingNow()) return;
        if (!touch.down && Date.now() - touchEndedAt > 600) { touch = null; return; }
        if (Math.abs(pageTop() - touch.top) > 30) endEditing();
      };
      window.addEventListener("scroll", onScroll, { passive: true });
      window.visualViewport?.addEventListener("scroll", onScroll);
      window.addEventListener("pagehide", () => { if (queue.length) flush(); });
    },
    /** 共有メモ画面を差し込む。毎回同じ要素を使うので、入力中の状態が保たれる */
    /** @param {Element} placeholder @param {boolean} [opened] メモ画面を新しく開いたときはtrue（見出しを最近編集した順に並べ直す） */
    mount(placeholder, opened = false) {
      if (opened) shownOrder = null;
      placeholder.replaceWith(el);
      renderMemo();
    },
    /** 端末に保存したメモ（または未送信の変更）があるか */
    hasLocalData() {
      return loaded || queue.length > 0;
    },
    isEditing() {
      const active = document.activeElement;
      return Boolean(active && el.contains(active) && active.matches("input, textarea"));
    }
  };
}
