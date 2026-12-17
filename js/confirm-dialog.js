// @ts-check
// 家計簿全体で使う確認画面。ブラウザ標準の確認（OK／キャンセル）の代わりに、アプリと同じ見た目で出す。

/** @type {HTMLDialogElement | null} */
let dialog = null;
/** @type {((ok: boolean) => void) | null} */
let resolveCurrent = null;

function finish(ok) {
  if (dialog?.open) dialog.close();
  const resolve = resolveCurrent;
  resolveCurrent = null;
  resolve?.(ok);
}

function ensureDialog() {
  if (dialog?.isConnected) return dialog;
  dialog = document.createElement("dialog");
  dialog.className = "card expense-discard-dialog app-confirm";
  dialog.setAttribute("aria-labelledby", "app-confirm-title");
  dialog.setAttribute("aria-describedby", "app-confirm-description");
  dialog.innerHTML = `
    <h2 id="app-confirm-title"></h2>
    <p id="app-confirm-description"></p>
    <div class="modal-actions">
      <button type="button" class="secondary" data-app-confirm="cancel">キャンセル</button>
      <button type="button" class="primary" data-app-confirm="ok">OK</button>
    </div>`;
  // ダイアログ内の操作は、画面全体のクリック処理へ渡さない
  dialog.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = /** @type {HTMLElement} */ (event.target).closest("[data-app-confirm]");
    if (button) finish(/** @type {HTMLElement} */ (button).dataset.appConfirm === "ok");
    else if (event.target === dialog) finish(false);
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    finish(false);
  });
  document.body.append(dialog);
  return dialog;
}

/**
 * 確認画面を出し、「OK側」が押されたらtrueを返す。
 * @param {{ title: string, description?: string, okLabel?: string, danger?: boolean }} options
 * @returns {Promise<boolean>}
 */
export function askConfirm({ title, description = "", okLabel = "OK", danger = false }) {
  const node = ensureDialog();
  if (typeof node.showModal !== "function") return Promise.resolve(window.confirm(description ? `${title}\n${description}` : title));
  if (resolveCurrent) finish(false);
  /** @type {HTMLElement} */ (node.querySelector("h2")).textContent = title;
  const text = /** @type {HTMLElement} */ (node.querySelector("p"));
  text.textContent = description;
  text.hidden = !description;
  const ok = /** @type {HTMLElement} */ (node.querySelector("[data-app-confirm=ok]"));
  ok.textContent = okLabel;
  ok.className = danger ? "danger" : "primary";
  node.showModal();
  /** @type {HTMLElement} */ (node.querySelector("[data-app-confirm=cancel]")).focus();
  return new Promise((resolve) => { resolveCurrent = resolve; });
}

export const isConfirmOpen = () => Boolean(dialog?.open);
