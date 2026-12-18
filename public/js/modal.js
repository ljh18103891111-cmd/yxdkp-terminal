/**
 * Accessible Layered Modal & Dialog System for Yxdkp Terminal.
 * - Replaces Electron-unsupported window.prompt() and window.confirm().
 * - Manages focus trap, Esc closes ONLY the topmost layer, restores focus to trigger element.
 * - Guards IME composition so Chinese input candidate selection never prematurely submits.
 * - Provides C3 Import Preview & Confirmation dialog with safe 404 handling.
 */

import { esc } from "./views.js";
import { iconHtml } from "./icons.js";
import { isImeComposing } from "./format.js";

const layerStack = [];

export function hasOpenModal() {
  return layerStack.length > 0;
}

export function pushLayer(layer) {
  layerStack.push(layer);
}

export function removeLayer(layer) {
  const idx = layerStack.indexOf(layer);
  if (idx >= 0) layerStack.splice(idx, 1);
}

/**
 * Closes ONLY the topmost registered modal/drawer layer and restores focus.
 * Returns true if a layer was closed.
 */
export function closeTopLayer() {
  if (layerStack.length === 0) return false;
  const top = layerStack[layerStack.length - 1];
  top.close?.();
  return true;
}

function getFocusable(root) {
  return Array.from(
    root.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')
  ).filter((el) => el.offsetParent !== null);
}

function createModalShell({ title, subtitle = "", width = 440, danger = false, bodyHtml = "", footerHtml = "", onClose }) {
  const triggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const backdrop = document.createElement("div");
  backdrop.className = "yx-modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = `yx-modal${danger ? " is-danger" : ""}`;
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  const titleId = `yx-modal-title-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  dialog.setAttribute("aria-labelledby", titleId);
  dialog.style.width = `min(${width}px, 94vw)`;

  dialog.innerHTML = `
    <div class="yx-modal-head">
      <div>
        <h2 id="${titleId}" class="yx-modal-title">${esc(title)}</h2>
        ${subtitle ? `<div class="yx-modal-sub">${esc(subtitle)}</div>` : ""}
      </div>
      <button type="button" class="btn-icon yx-modal-x" aria-label="关闭对话框" title="关闭 (Esc)">${iconHtml("close")}</button>
    </div>
    <div class="yx-modal-body">${bodyHtml}</div>
    <div class="yx-modal-foot">${footerHtml}</div>
  `;

  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  let closed = false;
  let busy = false;

  const close = (result = null) => {
    if (closed) return;
    closed = true;
    removeLayer(layer);
    document.removeEventListener("keydown", onKeyDown, true);
    backdrop.remove();
    if (triggerEl && typeof triggerEl.focus === "function" && document.contains(triggerEl)) {
      try { triggerEl.focus(); } catch {}
    }
    onClose?.(result);
  };

  const layer = {
    close: () => {
      if (!busy) close(null);
    }
  };
  pushLayer(layer);

  const onKeyDown = (ev) => {
    if (layerStack[layerStack.length - 1] !== layer) return;
    if (ev.key === "Escape") {
      if (isImeComposing(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (!busy) close(null);
      return;
    }
    if (ev.key === "Tab") {
      const focusables = getFocusable(dialog);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  };

  document.addEventListener("keydown", onKeyDown, true);
  backdrop.addEventListener("mousedown", (ev) => {
    if (ev.target === backdrop && !busy) close(null);
  });
  dialog.querySelector(".yx-modal-x")?.addEventListener("click", () => {
    if (!busy) close(null);
  });

  return {
    backdrop,
    dialog,
    close,
    setBusy(flag) {
      busy = Boolean(flag);
      dialog.querySelectorAll("button, input, select").forEach((el) => {
        if (el.dataset.keepEnabled !== "1") el.disabled = busy;
      });
    },
    isBusy: () => busy
  };
}

/**
 * In-app prompt dialog replacing window.prompt() (B1.1).
 * Supports trim, maxLength (default 40), Enter submit, Esc cancel, IME guard,
 * async onSubmit with duplicate-click prevention and input preservation on error.
 */
export function openPromptModal({
  title = "请输入",
  subtitle = "",
  label = "名称",
  defaultValue = "",
  placeholder = "",
  maxLength = 40,
  confirmText = "确认",
  cancelText = "取消",
  onSubmit
}) {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      resolve(val);
    };

    const shell = createModalShell({
      title,
      subtitle,
      width: 420,
      bodyHtml: `
        <div class="yx-field">
          <div class="yx-field-head">
            <label for="yxPromptInput">${esc(label)}</label>
            <span id="yxPromptCount" class="muted mono">0 / ${maxLength}</span>
          </div>
          <input id="yxPromptInput" class="yx-input" type="text" maxlength="${maxLength}" value="${esc(defaultValue)}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false" />
          <div class="yx-field-hint">首尾空格自动去除，最多 ${maxLength} 字 · 回车确认 / Esc 取消</div>
          <div id="yxPromptErr" class="yx-field-err" role="alert" hidden></div>
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn-chip" data-modal-cancel="1">${esc(cancelText)}</button>
        <button type="button" class="btn-go" data-modal-confirm="1">${esc(confirmText)}</button>
      `,
      onClose: () => finish(null)
    });

    const input = shell.dialog.querySelector("#yxPromptInput");
    const countEl = shell.dialog.querySelector("#yxPromptCount");
    const errEl = shell.dialog.querySelector("#yxPromptErr");
    const confirmBtn = shell.dialog.querySelector("[data-modal-confirm]");
    const cancelBtn = shell.dialog.querySelector("[data-modal-cancel]");

    const updateCount = () => {
      const len = input.value.trim().length;
      countEl.textContent = `${len} / ${maxLength}`;
    };
    const setErr = (msg) => {
      if (!msg) {
        errEl.hidden = true;
        errEl.textContent = "";
      } else {
        errEl.hidden = false;
        errEl.textContent = msg;
      }
    };

    const submit = async () => {
      if (shell.isBusy()) return;
      const trimmed = input.value.trim();
      if (!trimmed) {
        setErr("名称不能为空，请输入有效内容");
        input.focus();
        return;
      }
      if (trimmed.length > maxLength) {
        setErr(`名称不能超过 ${maxLength} 个字符`);
        input.focus();
        return;
      }
      setErr("");
      if (typeof onSubmit === "function") {
        shell.setBusy(true);
        confirmBtn.textContent = "提交中…";
        try {
          const result = await onSubmit(trimmed);
          shell.setBusy(false);
          finish(result ?? trimmed);
          shell.close();
        } catch (err) {
          shell.setBusy(false);
          confirmBtn.textContent = confirmText;
          setErr(err?.message || "操作失败，请重试");
          input.focus();
        }
      } else {
        finish(trimmed);
        shell.close();
      }
    };

    input.addEventListener("input", () => {
      updateCount();
      if (!errEl.hidden) setErr("");
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !isImeComposing(ev)) {
        ev.preventDefault();
        submit();
      }
    });
    confirmBtn.addEventListener("click", submit);
    cancelBtn.addEventListener("click", () => {
      if (!shell.isBusy()) shell.close();
    });

    updateCount();
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  });
}

/**
 * In-app confirmation dialog replacing window.confirm() (B1.3, B4.3, B7.3).
 */
export function openConfirmModal({
  title = "确认操作",
  message = "",
  details = [],
  checkboxLabel = "",
  checkboxChecked = true,
  confirmText = "确认",
  cancelText = "取消",
  danger = false,
  onConfirm
}) {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      resolve(val);
    };

    const detailHtml = details.length
      ? `<dl class="yx-kv-list">${details.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd class="mono">${esc(v)}</dd></div>`).join("")}</dl>`
      : "";
    const cbHtml = checkboxLabel
      ? `<label class="yx-check-row"><input id="yxConfirmCheck" type="checkbox" ${checkboxChecked ? "checked" : ""} /><span>${esc(checkboxLabel)}</span></label>`
      : "";

    const shell = createModalShell({
      title,
      width: 440,
      danger,
      bodyHtml: `
        ${message ? `<p class="yx-confirm-msg">${esc(message)}</p>` : ""}
        ${detailHtml}
        ${cbHtml}
        <div id="yxConfirmErr" class="yx-field-err" role="alert" hidden></div>
      `,
      footerHtml: `
        <button type="button" class="btn-chip" data-modal-cancel="1">${esc(cancelText)}</button>
        <button type="button" class="${danger ? "btn-danger-solid" : "btn-go"}" data-modal-confirm="1">${esc(confirmText)}</button>
      `,
      onClose: () => finish(null)
    });

    const confirmBtn = shell.dialog.querySelector("[data-modal-confirm]");
    const cancelBtn = shell.dialog.querySelector("[data-modal-cancel]");
    const errEl = shell.dialog.querySelector("#yxConfirmErr");
    const checkEl = shell.dialog.querySelector("#yxConfirmCheck");

    confirmBtn.addEventListener("click", async () => {
      if (shell.isBusy()) return;
      const checked = checkEl ? checkEl.checked : false;
      if (typeof onConfirm === "function") {
        shell.setBusy(true);
        confirmBtn.textContent = "处理中…";
        try {
          const res = await onConfirm({ checked });
          shell.setBusy(false);
          finish(res ?? { confirmed: true, checked });
          shell.close();
        } catch (err) {
          shell.setBusy(false);
          confirmBtn.textContent = confirmText;
          errEl.hidden = false;
          errEl.textContent = err?.message || "操作失败";
        }
      } else {
        finish({ confirmed: true, checked });
        shell.close();
      }
    });

    cancelBtn.addEventListener("click", () => {
      if (!shell.isBusy()) shell.close();
    });

    requestAnimationFrame(() => confirmBtn.focus());
  });
}

/**
 * C3 Import Preview & Confirmation Modal (B1.3 / B1.4).
 * Never auto-calls write endpoint on preview or 404.
 * Invalidates preview if portfolioId changes before confirmation.
 */
export function openImportPreviewModal({
  portfolioId,
  portfolioName,
  fileName,
  format,
  previewSupported = true,
  previewError = "",
  previewData = null,
  isStillValid,
  onConfirmImport
}) {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      resolve(val);
    };

    const newCount = Number(previewData?.newCount ?? previewData?.validCount ?? 0);
    const dupRows = Array.isArray(previewData?.duplicateRows) ? previewData.duplicateRows : [];
    const invRows = Array.isArray(previewData?.invalidRows) ? previewData.invalidRows : [];

    let bodyHtml = `
      <dl class="yx-kv-list">
        <div><dt>目标组合</dt><dd>${esc(portfolioName)} <span class="muted mono">(${esc(portfolioId)})</span></dd></div>
        <div><dt>待导入文件</dt><dd class="mono">${esc(fileName)} (${esc(format.toUpperCase())})</dd></div>
      </dl>
    `;

    if (!previewSupported) {
      bodyHtml += `
        <div class="yx-alert-box warn">
          <strong>暂不支持导入预览</strong>
          <div>${esc(previewError || "当前本地服务未提供导入预览接口（404）。为保障账本安全，未自动执行写入操作。请升级本地服务后再试。")}</div>
        </div>
      `;
    } else {
      bodyHtml += `
        <div class="yx-import-stats">
          <div class="yx-import-stat"><span>新增有效行</span><strong class="up">${newCount}</strong></div>
          <div class="yx-import-stat"><span>疑似重复行</span><strong class="${dupRows.length ? "tone-amber" : "muted"}">${dupRows.length}</strong></div>
          <div class="yx-import-stat"><span>校验错误行</span><strong class="${invRows.length ? "down" : "muted"}">${invRows.length}</strong></div>
        </div>
        <div class="yx-import-opts">
          <label class="yx-field">
            <span>写入方式</span>
            <select id="yxImportMode" class="mini-select">
              <option value="append">追加到当前组合（保留已有流水）</option>
              <option value="replace">替换当前组合全部流水</option>
            </select>
          </label>
          <label class="yx-field">
            <span>疑似重复项处理</span>
            <select id="yxImportDupPolicy" class="mini-select" ${dupRows.length === 0 ? "disabled" : ""}>
              <option value="skip">跳过疑似重复行（推荐）</option>
              <option value="keep">保留重复行并全部入账</option>
            </select>
          </label>
        </div>
      `;

      if (dupRows.length > 0) {
        bodyHtml += `
          <div class="yx-import-section">
            <div class="yx-import-sec-title tone-amber">疑似重复行 (${dupRows.length})</div>
            <div class="yx-import-list">
              ${dupRows.slice(0, 20).map((r) => `
                <div class="yx-import-row">
                  <span class="mono muted">第 ${esc(r.row ?? r.line ?? "?")} 行</span>
                  <span>${esc(r.symbol || "")} ${esc(r.type || "")} ${esc(r.qty ?? "")} @ ${esc(r.price ?? "")}</span>
                  <span class="muted">${esc(r.reason || "与现有流水重复")}</span>
                </div>
              `).join("")}
            </div>
          </div>
        `;
      }

      if (invRows.length > 0) {
        bodyHtml += `
          <div class="yx-import-section">
            <div class="yx-import-sec-title down">错误行（不可导入，请先修正文件）(${invRows.length})</div>
            <div class="yx-import-list">
              ${invRows.slice(0, 20).map((r) => `
                <div class="yx-import-row err">
                  <span class="mono">第 ${esc(r.row ?? r.line ?? "?")} 行</span>
                  <span>${esc(r.reason || r.error || "字段校验失败")}</span>
                </div>
              `).join("")}
            </div>
          </div>
        `;
      }
      bodyHtml += `<div id="yxImportErr" class="yx-field-err" role="alert" hidden></div>`;
    }

    const canConfirm = previewSupported && invRows.length === 0 && (newCount > 0 || dupRows.length > 0);

    const shell = createModalShell({
      title: "导入流水预览与确认",
      subtitle: "确认前不会修改任何本地账本数据",
      width: 560,
      bodyHtml,
      footerHtml: previewSupported
        ? `
          <button type="button" class="btn-chip" data-modal-cancel="1">取消</button>
          <button type="button" class="btn-go" data-modal-confirm="1" ${canConfirm ? "" : "disabled"}>确认导入</button>
        `
        : `<button type="button" class="btn-go" data-modal-cancel="1">我知道了</button>`,
      onClose: () => finish(null)
    });

    const cancelBtn = shell.dialog.querySelector("[data-modal-cancel]");
    const confirmBtn = shell.dialog.querySelector("[data-modal-confirm]");
    const errEl = shell.dialog.querySelector("#yxImportErr");

    cancelBtn?.addEventListener("click", () => {
      if (!shell.isBusy()) shell.close();
    });

    confirmBtn?.addEventListener("click", async () => {
      if (shell.isBusy() || !canConfirm) return;
      if (typeof isStillValid === "function" && !isStillValid()) {
        if (errEl) {
          errEl.hidden = false;
          errEl.textContent = "组合或文件已变更，当前预览已失效，请重新选择文件预览。";
        }
        confirmBtn.disabled = true;
        return;
      }
      const mode = shell.dialog.querySelector("#yxImportMode")?.value || "append";
      const duplicatePolicy = shell.dialog.querySelector("#yxImportDupPolicy")?.value || "skip";
      shell.setBusy(true);
      confirmBtn.textContent = "导入中…";
      try {
        const res = await onConfirmImport({ mode, duplicatePolicy });
        shell.setBusy(false);
        finish(res);
        shell.close();
      } catch (err) {
        shell.setBusy(false);
        confirmBtn.textContent = "确认导入";
        if (errEl) {
          errEl.hidden = false;
          errEl.textContent = err?.message || "导入失败";
        }
      }
    });
  });
}

/**
 * Single transaction edit modal (B7.5 ④).
 */
export function openTxEditModal({ tx, onSave }) {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (v) => {
      if (resolved) return;
      resolved = true;
      resolve(v);
    };

    const shell = createModalShell({
      title: `编辑流水 · ${tx.symbol}`,
      subtitle: `记录 ID: ${tx.id}`,
      width: 460,
      bodyHtml: `
        <div class="yx-edit-grid">
          <label class="yx-field"><span>标的</span><input id="txEditSym" class="yx-input" value="${esc(tx.symbol)}" required /></label>
          <label class="yx-field"><span>方向</span>
            <select id="txEditType" class="mini-select">
              <option value="buy" ${tx.type === "buy" ? "selected" : ""}>买入 BUY</option>
              <option value="sell" ${tx.type === "sell" ? "selected" : ""}>卖出 SELL</option>
            </select>
          </label>
          <label class="yx-field"><span>数量</span><input id="txEditQty" class="yx-input mono" type="number" step="any" value="${esc(tx.qty)}" required /></label>
          <label class="yx-field"><span>单价 USD</span><input id="txEditPrice" class="yx-input mono" type="number" step="any" value="${esc(tx.price)}" required /></label>
          <label class="yx-field"><span>日期</span><input id="txEditDate" class="yx-input mono" type="date" value="${esc(tx.date || "")}" /></label>
          <label class="yx-field"><span>备注</span><input id="txEditNotes" class="yx-input" value="${esc(tx.notes || "")}" /></label>
        </div>
        <div id="txEditErr" class="yx-field-err" role="alert" hidden></div>
      `,
      footerHtml: `
        <button type="button" class="btn-chip" data-modal-cancel="1">取消</button>
        <button type="button" class="btn-go" data-modal-confirm="1">保存修改</button>
      `,
      onClose: () => finish(null)
    });

    const errEl = shell.dialog.querySelector("#txEditErr");
    const confirmBtn = shell.dialog.querySelector("[data-modal-confirm]");
    const cancelBtn = shell.dialog.querySelector("[data-modal-cancel]");
    cancelBtn.addEventListener("click", () => !shell.isBusy() && shell.close());
    confirmBtn.addEventListener("click", async () => {
      if (shell.isBusy()) return;
      const payload = {
        id: tx.id,
        symbol: shell.dialog.querySelector("#txEditSym").value.trim(),
        type: shell.dialog.querySelector("#txEditType").value,
        qty: Number(shell.dialog.querySelector("#txEditQty").value),
        price: Number(shell.dialog.querySelector("#txEditPrice").value),
        date: shell.dialog.querySelector("#txEditDate").value,
        notes: shell.dialog.querySelector("#txEditNotes").value.trim()
      };
      if (!payload.symbol || !Number.isFinite(payload.qty) || payload.qty <= 0 || !Number.isFinite(payload.price) || payload.price <= 0) {
        errEl.hidden = false;
        errEl.textContent = "标的、数量和单价必须为有效正数";
        return;
      }
      shell.setBusy(true);
      confirmBtn.textContent = "保存中…";
      try {
        const res = await onSave(payload);
        shell.setBusy(false);
        finish(res);
        shell.close();
      } catch (err) {
        shell.setBusy(false);
        confirmBtn.textContent = "保存修改";
        errEl.hidden = false;
        errEl.textContent = err?.message || "保存修改失败";
      }
    });
  });
}
