import { cleanItemText, cleanSectionTitle, comparePosition, itemColor, itemIndent, MEMO_OPS_LIMIT, memoOpProblem, positionBetween } from "../js/memo-core.js";

const TOMBSTONE_DAYS = 60;
const OP_LOG_DAYS = 60;

const sectionRow = (row) => ({
  id: row.id, title: row.title, position: row.position, deleted: Boolean(row.deleted),
  titleRev: row.title_rev, activityRev: row.activity_rev, pinnedRev: row.pinned_rev || 0, pinnedOrder: row.pinned_order || 0, rev: row.rev, updatedAt: row.updated_at
});
const itemRow = (row) => ({
  id: row.id, sectionId: row.section_id, text: row.text, checked: Boolean(row.checked), position: row.position,
  indent: row.indent || 0, bold: Boolean(row.bold), color: itemColor(row), deleted: Boolean(row.deleted), textRev: row.text_rev, rev: row.rev, updatedAt: row.updated_at
});

/**
 * 共有メモのSQLiteストア。
 * - 操作ごとにrevisionを1つ進め、変更した行へそのrevisionを付ける
 * - 端末は「どのrevisionまで受け取ったか」を持ち、差分だけを取得する
 * - 同じopIdの再送は結果を返すだけで二重に適用しない
 * - 同じ項目の本文を2人が同時に書き換えた場合は、片方を消さずに両方を残す
 */
export function openMemoStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memo_meta (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, purged_through INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS memo_sections (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, position TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
      title_rev INTEGER NOT NULL, title_by TEXT, rev INTEGER NOT NULL, updated_at TEXT NOT NULL,
      activity_rev INTEGER NOT NULL DEFAULT 0,
      pinned_rev INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS memo_items (
      id TEXT PRIMARY KEY, section_id TEXT NOT NULL, text TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0,
      position TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, text_rev INTEGER NOT NULL, text_by TEXT,
      rev INTEGER NOT NULL, updated_at TEXT NOT NULL,
      indent INTEGER NOT NULL DEFAULT 0,
      bold INTEGER NOT NULL DEFAULT 0,
      color TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS memo_sections_rev ON memo_sections (rev);
    CREATE INDEX IF NOT EXISTS memo_items_rev ON memo_items (rev);
    CREATE INDEX IF NOT EXISTS memo_items_section ON memo_items (section_id);
    CREATE TABLE IF NOT EXISTS memo_ops (op_id TEXT PRIMARY KEY, client_id TEXT, result TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT OR IGNORE INTO memo_meta (id, revision, purged_through) VALUES (1, 0, 0);
  `);

  // ピン留め（0は留めていない。留めた操作のrevisionを持つ）
  if (!db.prepare("PRAGMA table_info(memo_sections)").all().some((column) => column.name === "pinned_rev")) {
    db.exec("ALTER TABLE memo_sections ADD COLUMN pinned_rev INTEGER NOT NULL DEFAULT 0");
  }
  // 字下げ（段落）。既存の項目は0段のまま
  if (!db.prepare("PRAGMA table_info(memo_items)").all().some((column) => column.name === "indent")) {
    db.exec("ALTER TABLE memo_items ADD COLUMN indent INTEGER NOT NULL DEFAULT 0");
  }
  // 太字・文字色（行ごと）
  const itemColumns = db.prepare("PRAGMA table_info(memo_items)").all().map((column) => column.name);
  if (!itemColumns.includes("bold")) db.exec("ALTER TABLE memo_items ADD COLUMN bold INTEGER NOT NULL DEFAULT 0");
  if (!itemColumns.includes("color")) db.exec("ALTER TABLE memo_items ADD COLUMN color TEXT NOT NULL DEFAULT ''");
  // 見出しを「最近編集した順」に並べるため、見出しと中の項目の最終変更revisionを持つ
  if (!db.prepare("PRAGMA table_info(memo_sections)").all().some((column) => column.name === "activity_rev")) {
    db.transaction(() => {
      db.exec("ALTER TABLE memo_sections ADD COLUMN activity_rev INTEGER NOT NULL DEFAULT 0");
      db.prepare("UPDATE memo_meta SET revision = revision + 1 WHERE id = 1").run();
      const { revision } = db.prepare("SELECT revision FROM memo_meta WHERE id = 1").get();
      db.prepare(`UPDATE memo_sections SET activity_rev = MAX(rev, COALESCE((SELECT MAX(rev) FROM memo_items WHERE memo_items.section_id = memo_sections.id), 0)),
        rev = ?`).run(revision);
    })();
  }

  // 既存のピン留めは現在の表示順を引き継ぐ。
  if (!db.prepare("PRAGMA table_info(memo_sections)").all().some((column) => column.name === "pinned_order")) {
    db.transaction(() => {
      db.exec("ALTER TABLE memo_sections ADD COLUMN pinned_order INTEGER NOT NULL DEFAULT 0");
      const pinned = db.prepare("SELECT id FROM memo_sections WHERE pinned_rev > 0 ORDER BY activity_rev DESC, position, id").all();
      if (pinned.length) {
        db.prepare("UPDATE memo_meta SET revision = revision + 1 WHERE id = 1").run();
        const { revision } = db.prepare("SELECT revision FROM memo_meta WHERE id = 1").get();
        const update = db.prepare("UPDATE memo_sections SET pinned_order = ?, rev = ? WHERE id = ?");
        pinned.forEach((row, index) => update.run(index + 1, revision, row.id));
      }
    })();
  }

  const q = {
    meta: db.prepare("SELECT revision, purged_through FROM memo_meta WHERE id = 1"),
    bump: db.prepare("UPDATE memo_meta SET revision = revision + 1 WHERE id = 1"),
    section: db.prepare("SELECT * FROM memo_sections WHERE id = ?"),
    item: db.prepare("SELECT * FROM memo_items WHERE id = ?"),
    sectionsSince: db.prepare("SELECT * FROM memo_sections WHERE rev > ?"),
    itemsSince: db.prepare("SELECT * FROM memo_items WHERE rev > ?"),
    liveSections: db.prepare("SELECT * FROM memo_sections WHERE deleted = 0"),
    liveItems: db.prepare("SELECT * FROM memo_items WHERE deleted = 0"),
    sectionItems: db.prepare("SELECT * FROM memo_items WHERE section_id = ? AND deleted = 0"),
    insertSection: db.prepare(`INSERT INTO memo_sections (id, title, position, deleted, title_rev, title_by, rev, updated_at, activity_rev)
      VALUES (@id, @title, @position, 0, @rev, @by, @rev, @now, @rev)`),
    updateSection: db.prepare(`UPDATE memo_sections SET title = @title, deleted = @deleted, title_rev = @titleRev, title_by = @titleBy,
      rev = @rev, activity_rev = @rev, updated_at = @now WHERE id = @id`),
    pinSection: db.prepare("UPDATE memo_sections SET pinned_rev = ?, pinned_order = ?, rev = ?, updated_at = ? WHERE id = ?"),
    orderPinned: db.prepare("UPDATE memo_sections SET pinned_order = ?, rev = ?, updated_at = ? WHERE id = ?"),
    lastPinnedOrder: db.prepare("SELECT COALESCE(MAX(pinned_order), 0) AS last FROM memo_sections WHERE pinned_rev > 0 AND deleted = 0"),
    pinnedOrderTaken: db.prepare("SELECT 1 FROM memo_sections WHERE pinned_rev > 0 AND deleted = 0 AND pinned_order = ? AND id != ?"),
    touchSection: db.prepare("UPDATE memo_sections SET activity_rev = ?, rev = ?, updated_at = ? WHERE id = ?"),
    insertItem: db.prepare(`INSERT INTO memo_items (id, section_id, text, checked, position, deleted, text_rev, text_by, rev, updated_at, indent, bold, color)
      VALUES (@id, @sectionId, @text, @checked, @position, 0, @rev, @by, @rev, @now, @indent, @bold, @color)`),
    updateItem: db.prepare(`UPDATE memo_items SET text = @text, checked = @checked, deleted = @deleted, text_rev = @textRev,
      text_by = @textBy, indent = @indent, bold = @bold, color = @color, rev = @rev, updated_at = @now WHERE id = @id`),
    op: db.prepare("SELECT result FROM memo_ops WHERE op_id = ?"),
    logOp: db.prepare("INSERT INTO memo_ops (op_id, client_id, result, created_at) VALUES (?, ?, ?, ?)")
  };

  const purge = db.transaction(() => {
    const cutoff = new Date(Date.now() - TOMBSTONE_DAYS * 86400000).toISOString();
    const maxRev = (table) => db.prepare(`SELECT MAX(rev) AS rev FROM ${table} WHERE deleted = 1 AND updated_at < ?`).get(cutoff).rev || 0;
    const through = Math.max(maxRev("memo_sections"), maxRev("memo_items"));
    if (through) {
      db.prepare("DELETE FROM memo_items WHERE deleted = 1 AND updated_at < ?").run(cutoff);
      db.prepare("DELETE FROM memo_sections WHERE deleted = 1 AND updated_at < ?").run(cutoff);
      db.prepare("UPDATE memo_meta SET purged_through = MAX(purged_through, ?) WHERE id = 1").run(through);
    }
    db.prepare("DELETE FROM memo_ops WHERE created_at < ?").run(new Date(Date.now() - OP_LOG_DAYS * 86400000).toISOString());
  });
  purge();

  const revision = () => q.meta.get().revision;

  /** since以降の差分。古すぎる、または0なら全件（full: true） */
  const changesSince = (since = 0) => {
    const meta = q.meta.get();
    const from = Number.isInteger(since) && since >= 0 ? since : 0;
    if (from === 0 || from < meta.purged_through || from > meta.revision) {
      return { revision: meta.revision, full: true, sections: q.liveSections.all().map(sectionRow), items: q.liveItems.all().map(itemRow) };
    }
    return { revision: meta.revision, full: false, from, sections: q.sectionsSince.all(from).map(sectionRow), items: q.itemsSince.all(from).map(itemRow) };
  };

  const nextRevision = () => { q.bump.run(); return revision(); };

  const saveSection = (row, rev, now) => q.updateSection.run({
    id: row.id, title: row.title, deleted: row.deleted ? 1 : 0, titleRev: row.title_rev, titleBy: row.title_by, rev, now
  });
  // 項目の変更は、その見出しの「最近の編集」も進める
  const touchSection = (sectionId, rev, now) => q.touchSection.run(rev, rev, now, sectionId);
  const saveItem = (row, rev, now) => {
    q.updateItem.run({
      id: row.id, text: row.text, checked: row.checked ? 1 : 0, deleted: row.deleted ? 1 : 0, textRev: row.text_rev,
      textBy: row.text_by, indent: row.indent || 0, bold: row.bold ? 1 : 0, color: itemColor(row), rev, now
    });
    touchSection(row.section_id, rev, now);
  };
  const insertItem = (row) => {
    q.insertItem.run(row);
    touchSection(row.sectionId, row.rev, row.now);
  };

  const restoreSectionRow = (section, rev, now) => {
    const conflict = section.pinned_rev > 0 && (!section.pinned_order || q.pinnedOrderTaken.get(section.pinned_order, section.id));
    const nextOrder = conflict ? q.lastPinnedOrder.get().last + 1 : section.pinned_order;
    saveSection({ ...section, deleted: 0 }, rev, now);
    if (conflict) q.orderPinned.run(nextOrder, rev, now, section.id);
  };

  // 見出しが消されていたら、追加・編集された項目を守るために見出しを戻す
  const reviveSection = (sectionId, rev, now) => {
    const section = q.section.get(sectionId);
    if (section?.deleted) restoreSectionRow(section, rev, now);
    return Boolean(section);
  };

  const nextItemPosition = (item) => {
    const siblings = q.sectionItems.all(item.section_id).map((row) => ({ id: row.id, position: row.position })).sort(comparePosition);
    const index = siblings.findIndex((row) => row.id === item.id);
    return positionBetween(item.position, siblings[index + 1]?.position || null);
  };

  const applyOne = (op, clientId, now) => {
    const problem = memoOpProblem(op);
    if (problem) return { status: "rejected", message: problem };
    const rev = nextRevision();

    // 元に戻す：消した見出し（と一緒に消えた項目）や項目を戻す
    if (op.type === "restoreSection") {
      const section = q.section.get(op.id);
      if (!section) return { status: "rejected", message: "見出しが見つかりません" };
      if (section.deleted) restoreSectionRow(section, rev, now);
      for (const id of op.itemIds) {
        const item = q.item.get(id);
        if (item && item.section_id === op.id && item.deleted) saveItem({ ...item, deleted: 0 }, rev, now);
      }
      return { status: "applied" };
    }

    if (op.type === "restoreItem") {
      const item = q.item.get(op.id);
      if (!item) return { status: "rejected", message: "項目が見つかりません" };
      if (item.deleted) {
        reviveSection(item.section_id, rev, now);
        saveItem({ ...item, deleted: 0 }, rev, now);
      }
      return { status: "applied" };
    }

    if (op.type === "addSection") {
      const existing = q.section.get(op.id);
      if (existing) {
        if (existing.deleted) restoreSectionRow(existing, rev, now);
        return { status: "applied" };
      }
      q.insertSection.run({ id: op.id, title: cleanSectionTitle(op.title), position: op.position, rev, by: clientId, now });
      return { status: "applied" };
    }

    if (op.type === "renameSection") {
      const section = q.section.get(op.id);
      if (!section) return { status: "rejected", message: "見出しが見つかりません" };
      const title = cleanSectionTitle(op.title);
      if (title === section.title && !section.deleted) return { status: "applied" };
      saveSection({ ...section, title, deleted: 0, title_rev: rev, title_by: clientId }, rev, now);
      return { status: "applied" };
    }

    if (op.type === "setPinned") {
      // ピン留めは編集ではないので「最近の編集」は進めない
      const section = q.section.get(op.id);
      if (!section) return { status: "rejected", message: "見出しが見つかりません" };
      if (Boolean(section.pinned_rev) === op.pinned) return { status: "applied" };
      q.pinSection.run(op.pinned ? rev : 0, op.pinned ? q.lastPinnedOrder.get().last + 1 : 0, rev, now, op.id);
      return { status: "applied" };
    }

    if (op.type === "reorderPinned") {
      if (!op.ids.every((id) => { const row = q.section.get(id); return row && !row.deleted && row.pinned_rev; })) {
        return { status: "rejected", message: "ピン留めされた見出しが見つかりません" };
      }
      op.ids.forEach((id, index) => q.orderPinned.run(index + 1, rev, now, id));
      return { status: "applied" };
    }

    if (op.type === "deleteSection") {
      const section = q.section.get(op.id);
      if (!section || section.deleted) return { status: "applied" };
      saveSection({ ...section, deleted: 1 }, rev, now);
      for (const item of q.sectionItems.all(op.id)) saveItem({ ...item, deleted: 1 }, rev, now);
      return { status: "applied" };
    }

    if (op.type === "addItem") {
      if (q.item.get(op.id)) return { status: "applied" };
      if (!reviveSection(op.sectionId, rev, now)) return { status: "rejected", message: "見出しが見つかりません" };
      insertItem({
        id: op.id, sectionId: op.sectionId, text: cleanItemText(op.text), checked: op.checked ? 1 : 0, indent: itemIndent(op), bold: 0, color: "",
        position: op.position, rev, by: clientId, now
      });
      return { status: "applied" };
    }

    const item = q.item.get(op.id);
    if (!item) return { status: "rejected", message: "項目が見つかりません" };

    if (op.type === "editItem") {
      const text = cleanItemText(op.text);
      if (item.deleted) {
        // 相手が消した項目を編集していた：入力を失わないよう項目を戻す
        reviveSection(item.section_id, rev, now);
        saveItem({ ...item, text, deleted: 0, text_rev: rev, text_by: clientId }, rev, now);
        return { status: "restored", message: "削除された項目を編集していたため、項目を戻しました" };
      }
      if (text === item.text) return { status: "applied" };
      const baseRev = Number.isInteger(op.baseRev) ? op.baseRev : 0;
      const changedByOther = item.text_rev > baseRev && item.text_by !== clientId;
      if (changedByOther) {
        // 同じ項目を同時に書き換えた：先に保存された本文はそのまま、こちらの本文を直下へ別項目として残す
        const conflictId = `${item.id.slice(0, 40)}_c${rev}`;
        insertItem({
          id: conflictId, sectionId: item.section_id, text, checked: 0, indent: item.indent || 0, bold: item.bold ? 1 : 0, color: itemColor(item), position: nextItemPosition(item), rev, by: clientId, now
        });
        return { status: "conflict", itemId: conflictId, message: "同じ項目が同時に編集されたため、両方の内容を残しました" };
      }
      saveItem({ ...item, text, text_rev: rev, text_by: clientId }, rev, now);
      return { status: "applied" };
    }

    if (op.type === "setStyle") {
      if (item.deleted) return { status: "applied" };
      const next = { ...item };
      if (op.bold !== undefined) next.bold = op.bold ? 1 : 0;
      if (op.color !== undefined) next.color = op.color;
      if (Boolean(next.bold) === Boolean(item.bold) && itemColor(next) === itemColor(item)) return { status: "applied" };
      saveItem(next, rev, now);
      return { status: "applied" };
    }

    if (op.type === "setIndent") {
      if (item.deleted || (item.indent || 0) === op.indent) return { status: "applied" };
      saveItem({ ...item, indent: op.indent }, rev, now);
      return { status: "applied" };
    }

    if (op.type === "setChecked") {
      if (item.deleted || Boolean(item.checked) === op.checked) return { status: "applied" };
      saveItem({ ...item, checked: op.checked ? 1 : 0 }, rev, now);
      return { status: "applied" };
    }

    if (op.type === "deleteItem") {
      if (!item.deleted) saveItem({ ...item, deleted: 1 }, rev, now);
      return { status: "applied" };
    }
    return { status: "rejected", message: "未対応の操作です" };
  };

  const clearChecked = (op, now) => {
    const problem = memoOpProblem(op);
    if (problem) return { status: "rejected", message: problem };
    const rev = nextRevision();
    // 送信側が見ていた項目のうち、今もチェック済みのものだけ消す（相手がその間に追加・チェックを外した項目は残る）
    for (const id of op.ids) {
      const item = q.item.get(id);
      if (item && !item.deleted && item.checked) saveItem({ ...item, deleted: 1 }, rev, now);
    }
    return { status: "applied" };
  };

  /**
   * 操作をまとめて適用する。全体を1トランザクションで処理する。
   * @returns {{ revision: number, from: number, results: any[] }}
   */
  const apply = db.transaction((clientId, ops) => {
    const from = revision();
    const now = new Date().toISOString();
    const results = ops.map((op) => {
      const opId = op?.opId;
      if (typeof opId === "string") {
        const logged = q.op.get(opId);
        if (logged) return { opId, ...JSON.parse(logged.result), duplicate: true };
      }
      const result = op?.type === "clearChecked" ? clearChecked(op, now) : applyOne(op, clientId, now);
      if (typeof opId === "string" && result.status !== "rejected") q.logOp.run(opId, clientId, JSON.stringify(result), now);
      return { opId, ...result };
    });
    return { revision: revision(), from, results };
  });

  const applyOps = (clientId, ops) => {
    if (typeof clientId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) {
      const error = new Error("端末IDが不正です"); error.status = 400; throw error;
    }
    if (!Array.isArray(ops) || ops.length > MEMO_OPS_LIMIT) {
      const error = new Error("操作の件数が不正です"); error.status = 400; throw error;
    }
    return apply(clientId, ops);
  };

  return { revision, changesSince, applyOps, purge };
}
