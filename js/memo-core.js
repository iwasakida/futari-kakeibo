// @ts-check
// 共有メモの共通ロジック。サーバー（scripts/memo-db.js）とブラウザ（js/memo.js）の両方で使う。

const DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";
export const MEMO_TEXT_LIMIT = 2048;
export const MEMO_TITLE_LIMIT = 80;
export const MEMO_OPS_LIMIT = 200;
export const MEMO_INDENT_MAX = 4;
/** 項目の文字色（空文字は標準の色） */
export const MEMO_COLORS = ["red", "orange", "green", "blue", "purple"];
const POSITION_PATTERN = /^[0-9a-z]{1,512}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function midpoint(a, b) {
  if (b !== null && a >= b) throw new Error("並び順の範囲が不正です");
  if (b !== null) {
    let n = 0;
    while ((a[n] || "0") === b[n]) n += 1;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a ? DIGITS.indexOf(a[0]) : 0;
  const digitB = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (digitB - digitA > 1) return DIGITS[Math.round((digitA + digitB) / 2)];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[digitA] + midpoint(a.slice(1), null);
}

function positionAfter(a) {
  if (!a) return "i";
  let zCount = 0;
  while (a[zCount] === "z") zCount += 1;
  const width = zCount + 1;
  const limit = 35 * 36 ** (width - 1);
  const head = a.slice(zCount, zCount + width).padEnd(width, "0");
  let next = Number.parseInt(head, 36) + 1;
  if (next % 36 === 0) next += 1;
  if (next < limit) return `${"z".repeat(zCount)}${next.toString(36).padStart(width, "0")}`;
  return `${"z".repeat(zCount + 1)}${"0".repeat(width)}1`;
}

/**
 * 2つの並び順キーの間に入るキーを返す。どちらもnullなら最初のキー。
 * キーは文字列比較で並び、末尾が0にならない。
 * @param {string | null} before
 * @param {string | null} after
 */
export function positionBetween(before, after) {
  const a = before || "";
  const b = after || null;
  if (b === null) return positionAfter(a);
  if (a >= b) return positionAfter(a);
  return midpoint(a, b);
}

export const comparePosition = (left, right) =>
  left.position < right.position ? -1 : left.position > right.position ? 1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;

export const isMemoId = (value) => typeof value === "string" && ID_PATTERN.test(value);
export const isMemoPosition = (value) => typeof value === "string" && POSITION_PATTERN.test(value) && !value.endsWith("0");

const cleanText = (value, limit) => String(value ?? "").replace(/[\r\n]+/g, " ").slice(0, limit);
export const cleanItemText = (value) => cleanText(value, MEMO_TEXT_LIMIT);

/** @param {string} text */
export function* memoItemLinks(text) {
  for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"'「」『』【】（）［］、。！？]+/gi)) {
    let label = match[0].replace(/[.,!?]+$/, "");
    const excess = (label.match(/\)/g)?.length || 0) - (label.match(/\(/g)?.length || 0);
    if (excess > 0) label = label.replace(new RegExp(`\\){1,${excess}}$`), "");
    if (URL.canParse(label)) yield { index: match.index, label };
  }
}
export const cleanSectionTitle = (value) => cleanText(value, MEMO_TITLE_LIMIT);

const OP_TYPES = new Set(["addSection", "renameSection", "deleteSection", "addItem", "editItem", "setChecked", "setIndent", "setPinned", "reorderPinned", "setStyle", "deleteItem", "clearChecked", "restoreItem", "restoreSection"]);
const isColor = (value) => value === "" || MEMO_COLORS.includes(value);
export const itemColor = (item) => (MEMO_COLORS.includes(item?.color) ? item.color : "");
const isIndent = (value) => Number.isInteger(value) && value >= 0 && value <= MEMO_INDENT_MAX;
export const itemIndent = (item) => (isIndent(item?.indent) ? item.indent : 0);

/** 送られてきた操作を検証し、問題があれば理由を返す */
export function memoOpProblem(op) {
  if (!op || typeof op !== "object") return "操作の形式が不正です";
  if (!isMemoId(op.opId)) return "操作IDが不正です";
  if (!OP_TYPES.has(op.type)) return "未対応の操作です";
  if (op.type === "reorderPinned") {
    if (!Array.isArray(op.ids) || !op.ids.length || op.ids.length > 1000 || !op.ids.every(isMemoId) || new Set(op.ids).size !== op.ids.length) return "並び順が不正です";
    return null;
  }
  if (op.type === "clearChecked") {
    if (!Array.isArray(op.ids) || op.ids.length > 1000 || !op.ids.every(isMemoId)) return "削除対象が不正です";
    return null;
  }
  if (op.type === "restoreSection" && (!Array.isArray(op.itemIds) || op.itemIds.length > 1000 || !op.itemIds.every(isMemoId))) return "戻す項目が不正です";
  if (!isMemoId(op.id)) return "メモIDが不正です";
  if (op.type === "addSection" && !isMemoPosition(op.position)) return "並び順が不正です";
  if (op.type === "addItem" && (!isMemoId(op.sectionId) || !isMemoPosition(op.position))) return "並び順が不正です";
  if (["addSection", "renameSection"].includes(op.type) && typeof op.title !== "string") return "見出しが不正です";
  if (["addItem", "editItem"].includes(op.type) && typeof op.text !== "string") return "本文が不正です";
  if (op.type === "setChecked" && typeof op.checked !== "boolean") return "チェック状態が不正です";
  if (op.type === "setIndent" && !isIndent(op.indent)) return "字下げが不正です";
  if (op.type === "setPinned" && typeof op.pinned !== "boolean") return "ピン留めの指定が不正です";
  if (op.type === "setStyle") {
    const hasBold = op.bold !== undefined;
    const hasColor = op.color !== undefined;
    if ((!hasBold && !hasColor) || (hasBold && typeof op.bold !== "boolean") || (hasColor && !isColor(op.color))) return "文字の書式が不正です";
  }
  if (op.type === "addItem" && op.indent !== undefined && !isIndent(op.indent)) return "字下げが不正です";
  return null;
}

/**
 * サーバー確定済みのメモに、未送信の操作を重ねた表示用データを作る。
 * @param {{ sections: Map<string, any>, items: Map<string, any> }} confirmed
 * @param {any[]} pending
 */
export function replayMemo(confirmed, pending) {
  const sections = new Map([...confirmed.sections].map(([id, row]) => [id, { ...row }]));
  const items = new Map([...confirmed.items].map(([id, row]) => [id, { ...row }]));
  // 未送信の操作は、どの確定済みの編集よりも新しいものとして扱う
  const LOCAL_ACTIVITY = 2 ** 50;
  const touch = (sectionId, index) => {
    const section = sections.get(sectionId);
    if (section) section.activityRev = LOCAL_ACTIVITY + index;
  };
  for (const [index, op] of pending.entries()) {
    if (op.type === "addSection") {
      if (!sections.has(op.id) || sections.get(op.id).deleted) sections.set(op.id, { id: op.id, title: cleanSectionTitle(op.title), position: op.position, deleted: false, titleRev: 0 });
      touch(op.id, index);
    } else if (op.type === "renameSection") {
      const section = sections.get(op.id);
      if (section) section.title = cleanSectionTitle(op.title);
      touch(op.id, index);
    } else if (op.type === "setPinned") {
      const section = sections.get(op.id);
      if (section && isPinned(section) !== op.pinned) {
        section.pinnedOrder = op.pinned ? Math.max(0, ...[...sections.values()].filter(isPinned).map((row) => row.pinnedOrder || 0)) + 1 : 0;
        section.pinnedRev = op.pinned ? LOCAL_ACTIVITY + index : 0;
      }
    } else if (op.type === "reorderPinned") {
      if (op.ids.every((id) => isPinned(sections.get(id)) && !sections.get(id).deleted)) {
        op.ids.forEach((id, order) => { sections.get(id).pinnedOrder = order + 1; });
      }
    } else if (op.type === "deleteSection") {
      const section = sections.get(op.id);
      if (section) section.deleted = true;
      for (const item of items.values()) if (item.sectionId === op.id) item.deleted = true;
    } else if (op.type === "addItem") {
      if (!items.has(op.id)) items.set(op.id, { id: op.id, sectionId: op.sectionId, text: cleanItemText(op.text), checked: Boolean(op.checked), indent: itemIndent(op), position: op.position, deleted: false, textRev: 0 });
      const section = sections.get(op.sectionId);
      if (section) section.deleted = false;
      touch(op.sectionId, index);
    } else if (op.type === "editItem") {
      const item = items.get(op.id);
      if (item) { item.text = cleanItemText(op.text); item.deleted = false; }
      if (item) touch(item.sectionId, index);
    } else if (op.type === "setStyle") {
      const item = items.get(op.id);
      if (item && !item.deleted) {
        if (op.bold !== undefined) item.bold = op.bold;
        if (op.color !== undefined) item.color = op.color;
        touch(item.sectionId, index);
      }
    } else if (op.type === "setIndent") {
      const item = items.get(op.id);
      if (item && !item.deleted) { item.indent = op.indent; touch(item.sectionId, index); }
    } else if (op.type === "setChecked") {
      const item = items.get(op.id);
      if (item && !item.deleted) item.checked = op.checked;
      if (item && !item.deleted) touch(item.sectionId, index);
    } else if (op.type === "restoreItem") {
      // 元に戻す：消した項目を戻す（見出しが消えていれば見出しも戻す）
      const item = items.get(op.id);
      if (item) {
        item.deleted = false;
        const section = sections.get(item.sectionId);
        if (section) section.deleted = false;
        touch(item.sectionId, index);
      }
    } else if (op.type === "restoreSection") {
      const section = sections.get(op.id);
      if (section) {
        if (isPinned(section) && [...sections.values()].some((other) => other.id !== section.id && !other.deleted && isPinned(other) && other.pinnedOrder === section.pinnedOrder)) {
          section.pinnedOrder = Math.max(0, ...[...sections.values()].filter((other) => !other.deleted && isPinned(other)).map((other) => other.pinnedOrder || 0)) + 1;
        }
        section.deleted = false;
        touch(op.id, index);
      }
      for (const id of op.itemIds) {
        const item = items.get(id);
        if (item?.sectionId === op.id) item.deleted = false;
      }
    } else if (op.type === "deleteItem") {
      const item = items.get(op.id);
      if (item) item.deleted = true;
      if (item) touch(item.sectionId, index);
    } else if (op.type === "clearChecked") {
      for (const id of op.ids) {
        const item = items.get(id);
        if (item?.checked) { item.deleted = true; touch(item.sectionId, index); }
      }
    }
  }
  return { sections, items };
}

const activityOf = (section) => section.activityRev ?? section.rev ?? 0;
export const isPinned = (section) => Boolean(section?.pinnedRev);

/** 表示順に並べた見出しと項目（削除済みを除く）。ピン留めした見出しは指定順で先頭、その後は最近編集したものが上 */
export function orderedMemo(memo) {
  const sections = [...memo.sections.values()].filter((section) => !section.deleted)
    .sort((left, right) => Number(isPinned(right)) - Number(isPinned(left))
      || (isPinned(left) && isPinned(right) ? (left.pinnedOrder || 0) - (right.pinnedOrder || 0) : 0)
      || activityOf(right) - activityOf(left) || comparePosition(left, right));
  const bySection = new Map(sections.map((section) => [section.id, []]));
  for (const item of memo.items.values()) {
    if (!item.deleted) bySection.get(item.sectionId)?.push(item);
  }
  return sections.map((section) => ({ ...section, items: bySection.get(section.id).sort(comparePosition) }));
}

const BULLET = /^\s*(?:[-*・•◦○●□■☐◯]\s*)?(?:\[( |x|X)?\]\s*)?/;
const CHECKED_BULLET = /^\s*(?:[☑✓✔✅]|-\s*\[[xX]\])\s*/;
const HEADING = /^\s*(?:【(.+)】|#{1,6}\s+(.+))\s*$/;

/**
 * iPhoneのメモなどから貼り付けた複数行テキストを、見出しと項目に分ける。
 * @param {string} text
 * 行頭の空白（タブ・全角スペース・半角スペース2つ）は字下げの段数になる。
 * @returns {{ heading: string | null, items: { text: string, checked: boolean, indent: number }[] }[]}
 */
export function parseMemoPaste(text) {
  const groups = [{ heading: null, items: [] }];
  for (const rawLine of String(text).split(/\r\n|\r|\n/)) {
    if (!rawLine.trim()) continue;
    const heading = rawLine.match(HEADING);
    if (heading) {
      groups.push({ heading: cleanSectionTitle(`【${(heading[1] || heading[2]).trim()}】`), items: [] });
      continue;
    }
    const checked = CHECKED_BULLET.test(rawLine) || /^\s*[-*]?\s*\[[xX]\]/.test(rawLine);
    const lead = rawLine.match(/^[\t \u3000]*/)[0];
    const indent = Math.min(MEMO_INDENT_MAX, [...lead].reduce((sum, char) => sum + (char === " " ? 0.5 : 1), 0) | 0);
    const line = rawLine.replace(CHECKED_BULLET, "").replace(BULLET, "").trim();
    if (line) groups.at(-1).items.push({ text: cleanItemText(line), checked, indent });
  }
  return groups.filter((group, index) => index > 0 || group.items.length);
}
