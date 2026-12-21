import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxUriParser } from "../utils/GxUriParser";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import {
  accessibleButton,
  accessibleControlsCss,
  createNonce,
  flexShellCss,
  isRetryMessage,
  liveRegionMarkup,
  liveRegionScript,
  retryableErrorPage,
  scriptNonceCsp,
  webviewBaseStyles,
  visuallyHiddenLabel,
  webviewA11yClientScript,
} from "../utils/webviewHtml";

function isStructureItem(item: unknown): boolean {
  if (typeof item !== "object" || item === null) return false;
  const { name, children } = item as { name?: unknown; children?: unknown };
  if (typeof name !== "string") return false;
  return children === undefined || (Array.isArray(children) && children.every(isStructureItem));
}

/**
 * Validates a message posted by the structure webview. Returns the structure to
 * save, or undefined if the message is not a well-formed save request (a tree
 * of items with string names under a top-level "children" array).
 */
export function parseSaveMessage(message: unknown): { children: unknown[] } | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const m = message as { command?: unknown; structure?: unknown };
  if (m.command !== "save") return undefined;
  const structure = m.structure as { children?: unknown } | null | undefined;
  if (typeof structure !== "object" || structure === null) return undefined;
  if (!Array.isArray(structure.children) || !structure.children.every(isStructureItem)) {
    return undefined;
  }
  return structure as { children: unknown[] };
}

export class StructureView {
  private static panels = new Map<string, vscode.WebviewPanel>();

  static async show(uri: vscode.Uri, provider: GxFileSystemProvider) {
    const info = GxUriParser.parse(uri);
    if (!info) return;

    const { name: objName, type: typeStr } = info;
    const uriKey = uri.toString() + ":VisualStructure";
    const target = typeStr ? `${typeStr}:${objName}` : objName;

    // Apenas Table é Read-Only. Transaction permite edição.
    const isReadOnly = typeStr === "Table";

    if (this.panels.has(uriKey)) {
      this.panels.get(uriKey)!.reveal(vscode.ViewColumn.Beside);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "gxVisualStructure",
      `${objName} - Structure`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, localResourceRoots: [] }
    );

    this.panels.set(uriKey, panel);
    let disposed = false;
    let isLoading = false;

    panel.onDidDispose(() => {
      disposed = true;
      this.panels.delete(uriKey);
    });

    const loadStructure = async () => {
      if (isLoading || disposed) return;
      isLoading = true;
      panel.webview.html = this.getHtml(objName, isReadOnly, panel.webview.cspSource);

      try {
        const result = await provider.callMcpTool("genexus_structure", {
          action: "get_visual",
          name: target,
        });
        if (disposed) return;
        if (result && !result.error) {
          panel.webview.postMessage({ type: "update", structure: result });
        } else {
          panel.webview.html = retryableErrorPage({
            title: "Structure Load Error",
            message: formatMcpErrorMessage("Structure Error:", result || "Unknown error"),
            cspSource: panel.webview.cspSource,
          });
        }
      } catch (e) {
        if (!disposed) {
          panel.webview.html = retryableErrorPage({
            title: "Structure Load Error",
            message: formatMcpErrorMessage("Structure Error:", e),
            cspSource: panel.webview.cspSource,
          });
        }
      } finally {
        isLoading = false;
      }
    };

    panel.webview.onDidReceiveMessage(async (message) => {
      if (isRetryMessage(message)) {
        await loadStructure();
        return;
      }

      const structure = isReadOnly ? undefined : parseSaveMessage(message);
      if (structure) {
        try {
          const saveResult = await provider.callMcpTool(
            "genexus_structure",
            {
              action: "update_visual",
              name: target,
              payload: structure,
            },
            180000
          );
          if (disposed) return;
          if (saveResult && saveResult.status === "Success") {
            panel.webview.postMessage({ type: "success" });
            vscode.window.setStatusBarMessage(`$(check) Structure saved for ${objName}`, 3000);
          } else {
            panel.webview.postMessage({
              type: "error",
              message: formatMcpErrorMessage("Save failed:", saveResult || "Save failed"),
            });
          }
        } catch (e) {
          if (!disposed) {
            panel.webview.postMessage({
              type: "error",
              message: formatMcpErrorMessage("Save failed:", e),
            });
          }
        }
      }
    });

    await loadStructure();
  }

  /** Exported for testing. */
  static getHtml(objName: string, isReadOnly: boolean, cspSource: string, nonce = createNonce()): string {
    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta http-equiv="Content-Security-Policy" content="${scriptNonceCsp(cspSource, nonce)}">
        <style>
          ${flexShellCss()}
          ${webviewBaseStyles()}
          ${accessibleControlsCss()}
          :root {
            --tree-indent: 20px;
          }
          .toolbar {
            background: var(--nexus-surface); padding: 8px 12px; border-bottom: 1px solid var(--nexus-border);
          }
          .toolbar button {
            background: var(--nexus-btn-secondary-bg); color: var(--nexus-btn-secondary-fg);
            border: 1px solid transparent; padding: 4px 10px; cursor: pointer; border-radius: 2px;
            display: flex; align-items: center; gap: 6px; font-size: 12px;
          }
          .toolbar button:hover { background: var(--nexus-btn-secondary-hover-bg); }
          .toolbar button.primary { background: var(--nexus-btn-primary-bg); color: var(--nexus-btn-primary-fg); }
          .toolbar button.primary:hover { background: var(--nexus-btn-primary-hover-bg); }

          .search-container { position: relative; flex: 1 1 140px; min-width: 120px; max-width: 300px; }
          .search-input {
            width: 100%; box-sizing: border-box; background: var(--nexus-input-bg); color: var(--nexus-input-fg);
            border: 1px solid var(--nexus-input-border); padding: 4px 8px; border-radius: 2px; font-size: 12px;
          }
          .search-input:focus { border-color: var(--nexus-focus); outline: 1px solid var(--nexus-focus); outline-offset: -1px; }

          .table-container { flex: 1 1 auto; min-height: 0; overflow: auto; --nexus-scroll-padding-top: 40px; }
          .tree-table { width: 100%; min-width: 600px; border-collapse: collapse; table-layout: fixed; }
          .tree-table th {
            text-align: left; background: var(--nexus-surface); padding: 8px 10px;
            border-bottom: 1px solid var(--nexus-border); border-right: 1px solid var(--nexus-border);
            font-weight: 600; color: var(--nexus-fg); position: sticky; top: 0; z-index: 20;
          }
          .tree-table td {
            padding: 4px 10px; border-bottom: 1px solid var(--nexus-border); border-right: 1px solid var(--nexus-border);
            vertical-align: middle; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
          }
          .tree-table tr:hover { background-color: var(--nexus-hover-bg); }
          .tree-table tr.selected { background-color: var(--nexus-selection-bg); color: var(--nexus-selection-fg); }

          .item-name-cell { display: flex; align-items: center; position: relative; min-height: 24px; }
          .indent { display: inline-block; width: var(--tree-indent); flex-shrink: 0; }
          .icon { margin-right: 6px; width: 16px; height: 16px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
          button.icon {
            background: transparent; border: none; padding: 0; cursor: pointer; border-radius: 2px;
            min-width: 24px; min-height: 24px;
          }
          button.icon:hover { background: var(--vscode-toolbar-hoverBackground, var(--nexus-hover-bg)); }

          .key-icon { color: var(--nexus-icon-key); cursor: pointer; }
          .attr-icon { color: var(--nexus-icon-attr); }
          .level-icon { color: var(--nexus-icon-level); }

          .level-row { font-weight: 600; background: var(--nexus-sidebar-bg); }
          .formula-text { color: var(--nexus-status-success); font-style: italic; }

          .actions-cell { width: 36px; text-align: center; border-right: none !important; }
          .btn-del {
            cursor: pointer; color: var(--nexus-muted-fg); font-size: 16px; border: 1px solid transparent;
            background: transparent; padding: 2px; border-radius: 2px;
            min-width: 24px; min-height: 24px; display: inline-flex; align-items: center; justify-content: center;
          }
          .btn-del:hover { background: var(--vscode-toolbar-hoverBackground, var(--nexus-hover-bg)); color: var(--nexus-status-error); }
          .btn-del:focus-visible { opacity: 1; background: var(--vscode-toolbar-hoverBackground, var(--nexus-hover-bg)); color: var(--nexus-status-error); }

          #status { margin-left: auto; font-size: 11px; color: var(--nexus-fg); }
          #status.error { color: var(--nexus-status-error); }
          #status.success { color: var(--nexus-status-success); }

          .editable { cursor: text; transition: background 0.1s; }
          .editable:focus { background: var(--nexus-input-bg) !important; outline: 1px solid var(--nexus-focus); outline-offset: -1px; }

          select.nullable-select {
             width: 100%; border: 1px solid transparent; background: transparent; font-family: inherit; font-size: inherit; color: inherit; appearance: none;
             cursor: pointer;
          }
          select.nullable-select:focus { border-color: var(--nexus-focus); outline: 1px solid var(--nexus-focus); outline-offset: -1px; }
          .type-input {
            width: 100%; box-sizing: border-box; border: 1px solid transparent; background: transparent; font-family: inherit; font-size: inherit; color: inherit;
          }
          .type-input:focus { background: var(--nexus-input-bg); color: var(--nexus-input-fg); border-color: var(--nexus-focus); outline: 1px solid var(--nexus-focus); outline-offset: -1px; }
          .type-input:focus-visible,
          select.nullable-select:focus-visible,
          .btn-del:focus-visible,
          button.icon:focus-visible {
            outline: 2px solid var(--vscode-focusBorder);
            outline-offset: -2px;
          }
          .toolbar button:focus-visible {
            outline: 2px solid var(--vscode-focusBorder);
            outline-offset: 2px;
          }
          .readonly-badge {
            margin-left: 10px;
          }
          .save-error-banner {
            flex: 0 0 auto;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 8px 12px;
            background: var(--nexus-surface);
            border-bottom: 1px solid var(--nexus-border);
            border-left: 3px solid var(--nexus-status-error);
            color: var(--nexus-fg);
          }
          .save-error-banner[hidden] {
            display: none;
          }
          .save-error-message {
            flex: 1 1 240px;
            color: var(--nexus-status-error);
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            font-size: 12px;
          }
          .save-error-actions {
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            align-items: center;
          }
        </style>
      </head>
      <body>
        <div class="toolbar webview-header">
          ${
            !isReadOnly
              ? '<button id="btn-add-attr"><span>➕</span> Attr</button><button id="btn-add-level"><span>📁</span> Level</button>'
              : '<span class="nexus-badge readonly-badge">READ-ONLY (Edit in Transaction)</span>'
          }
          <div class="search-container">
            ${visuallyHiddenLabel("filter-input", "Filter structure items")}
            <input type="text" class="search-input" placeholder="Filter..." id="filter-input">
          </div>
          ${!isReadOnly ? '<button class="primary" id="btn-save"><span>💾</span> Save</button>' : ""}
          <div id="status">Loading...</div>
        </div>
        <div id="save-error-banner" class="save-error-banner" role="alert" hidden>
          <div id="save-error-message" class="save-error-message"></div>
          <div class="save-error-actions">
            ${!isReadOnly ? accessibleButton({ id: "btn-retry-save", label: "Retry Save", ariaLabel: "Retry saving structure", className: "nexus-btn nexus-btn-primary" }) : ""}
            ${accessibleButton({ id: "btn-dismiss-error", label: "Dismiss", ariaLabel: "Dismiss save error", className: "nexus-btn" })}
          </div>
        </div>
        ${liveRegionMarkup()}

        <datalist id="gx-types">
          <option value="NUMERIC"></option><option value="CHARACTER"></option><option value="VARCHAR"></option>
          <option value="LONGVARCHAR"></option><option value="DATE"></option><option value="DATETIME"></option>
          <option value="BOOLEAN"></option><option value="GUID"></option><option value="IMAGE"></option>
          <option value="BLOB"></option><option value="VIDEO"></option><option value="AUDIO"></option>
        </datalist>

        <div class="table-container webview-main">
          <div id="content">Loading Structure...</div>
        </div>

        <script nonce="${nonce}">
          const vscode = acquireVsCodeApi();
          const isReadOnly = ${isReadOnly};
          let currentData = null;
          let filterText = "";

          ${webviewA11yClientScript()}
          const esc = gxA11y.esc;
          ${liveRegionScript()}

          function setStatus(text, type = '', announceText) {
            const el = document.getElementById('status');
            if (el) {
              el.innerText = text;
              el.className = type;
            }
            announceLive(announceText || text, type === 'error' ? 'assertive' : 'polite');
          }

          window.onerror = function(msg, url, line, col, error) {
            const errStr = msg + " at " + line + ":" + col;
            setStatus("JS Error: " + errStr, 'error');
            console.error(errStr, error);
            return false;
          };

          announceLive('Loading structure...', 'polite');

          const saveErrorBannerEl = document.getElementById('save-error-banner');
          const saveErrorMessageEl = document.getElementById('save-error-message');

          function showSaveError(message) {
            if (!saveErrorBannerEl || !saveErrorMessageEl) return;
            saveErrorMessageEl.textContent = message || 'Save failed';
            saveErrorBannerEl.hidden = false;
          }

          function hideSaveError() {
            if (!saveErrorBannerEl || !saveErrorMessageEl) return;
            saveErrorBannerEl.hidden = true;
            saveErrorMessageEl.textContent = '';
          }

          window.addEventListener('message', event => {
            const data = event.data;
            if (data.type === 'update') {
              hideSaveError();
              currentData = data.structure;
              renderStructure();
              if (!currentData || !currentData.children || currentData.children.length === 0) {
                setStatus('No structure data available', '');
              } else {
                setStatus('Loaded', 'success', 'Structure loaded');
              }
            } else if (data.type === 'error') {
              const errorText = data.message || 'Save failed';
              setStatus('Error', 'error', 'Error: ' + errorText);
              showSaveError(errorText);
            } else if (data.type === 'success') {
              hideSaveError();
              setStatus('Saved', 'success');
            }
          });

          // Handlers are wired here (the CSP forbids inline onclick/oninput/...).
          // Row events are delegated because the table is re-rendered on change.
          const tableContainerEl = document.querySelector('.table-container');
          const contentEl = document.getElementById('content');
          let stickyHeaderObserver = null;

          function disconnectStickyHeaderObserver() {
            if (stickyHeaderObserver) {
              stickyHeaderObserver.disconnect();
              stickyHeaderObserver = null;
            }
          }

          function updateStickyHeaderOffset(thead) {
            if (!tableContainerEl || !thead) return;
            const height = thead.getBoundingClientRect().height;
            if (height > 0) {
              tableContainerEl.style.setProperty('--nexus-scroll-padding-top', (Math.ceil(height) + 4) + 'px');
            }
          }

          function syncStickyHeaderOffset() {
            disconnectStickyHeaderObserver();
            if (!tableContainerEl) return;
            const thead = contentEl.querySelector('thead');
            if (!thead) {
              tableContainerEl.style.removeProperty('--nexus-scroll-padding-top');
              return;
            }
            updateStickyHeaderOffset(thead);
            if (typeof ResizeObserver === 'function') {
              stickyHeaderObserver = new ResizeObserver(() => {
                updateStickyHeaderOffset(thead);
              });
              stickyHeaderObserver.observe(thead);
            }
          }

          window.addEventListener('resize', () => {
            const thead = contentEl.querySelector('thead');
            if (thead) updateStickyHeaderOffset(thead);
          });
          function rowIdOf(el) {
            const row = el.closest('tr[data-id]');
            return row ? row.dataset.id : null;
          }
          function isFormControl(el) {
            return el.tagName === 'INPUT' || el.tagName === 'SELECT';
          }
          contentEl.addEventListener('click', event => {
            const el = event.target.closest('[data-action]');
            const id = el ? rowIdOf(el) : null;
            if (id === null) return;
            if (el.dataset.action === 'toggle-key') toggleKey(id);
            else if (el.dataset.action === 'delete-row') deleteRow(id);
          });
          // contenteditable cells: focusout bubbles (blur does not).
          contentEl.addEventListener('focusout', event => {
            const el = event.target;
            if (!el.dataset || !el.dataset.field || isFormControl(el)) return;
            const id = rowIdOf(el);
            if (id !== null) updateLocalData(id, el.dataset.field, el.innerText);
          });
          contentEl.addEventListener('change', event => {
            const el = event.target;
            if (!el.dataset || !el.dataset.field || !isFormControl(el)) return;
            const id = rowIdOf(el);
            if (id !== null) updateLocalData(id, el.dataset.field, el.value);
          });
          const addAttrBtn = document.getElementById('btn-add-attr');
          if (addAttrBtn) addAttrBtn.addEventListener('click', () => addRow(false));
          const addLevelBtn = document.getElementById('btn-add-level');
          if (addLevelBtn) addLevelBtn.addEventListener('click', () => addRow(true));
          const saveBtn = document.getElementById('btn-save');
          if (saveBtn) saveBtn.addEventListener('click', requestSave);
          const retrySaveBtn = document.getElementById('btn-retry-save');
          if (retrySaveBtn) retrySaveBtn.addEventListener('click', requestSave);
          const dismissErrorBtn = document.getElementById('btn-dismiss-error');
          if (dismissErrorBtn) {
            dismissErrorBtn.addEventListener('click', () => {
              hideSaveError();
              if (saveBtn) saveBtn.focus();
            });
          }
          document.getElementById('filter-input').addEventListener('input', event => filterRows(event.target.value));

          function filterRows(text) {
            filterText = text.toLowerCase();
            renderStructure();
          }

          const icons = {
            key: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M11.5 1a3.49 3.49 0 0 0-3.3 2.33l-.1.3L1 11.06V15h3.94l1.37-1.37.13-.53-.53-.13L5 13.06V12h1v-1H5v-1h1V9h1v1h1.06l3.11-3.11.3-.1A3.5 3.5 0 1 0 11.5 1zm0 5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>',
            attr: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M1 2v12h14V2H1zm13 11H2V3h12v10zM4 5h8v1H4V5zm0 3h8v1H4V8zm0 3h5v1H4v-1z"/></svg>',
            level: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M14.5 3H7.71l-2-2H1.5l-.5.5v11l.5.5h13l.5-.5v-9l-.5-.5zM14 12H2V2h3.29l2 2H14v8z"/></svg>'
          };

          function getActiveFocusTarget() {
            const active = document.activeElement;
            if (!active || !contentEl.contains(active)) return null;
            const rowId = rowIdOf(active);
            if (rowId === null) return null;
            if (active.dataset && active.dataset.action) {
              return { rowId, action: active.dataset.action };
            }
            if (active.dataset && active.dataset.field) {
              return { rowId, field: active.dataset.field };
            }
            return null;
          }

          function findRowById(rowId) {
            const rows = contentEl.querySelectorAll('tr[data-id]');
            for (const row of rows) {
              if (row.dataset.id === rowId) return row;
            }
            return null;
          }

          function restoreFocus(target) {
            if (!target) return;
            if (target.elementId) {
              const el = document.getElementById(target.elementId);
              if (el) el.focus();
              return;
            }
            if (target.rowId == null) return;
            const row = findRowById(String(target.rowId));
            if (!row) return;
            let el = null;
            if (target.action) {
              el = row.querySelector('[data-action="' + target.action + '"]');
            } else if (target.field) {
              el = row.querySelector('[data-field="' + target.field + '"]');
            }
            if (el) el.focus();
          }

          function collectVisibleRowIds(items, parentId, out) {
            items.forEach((item, index) => {
              const id = (parentId ? parentId + '-' : '') + index;
              if (filterText && !String(item.name || '').toLowerCase().includes(filterText)) {
                if (item.children) collectVisibleRowIds(item.children, id, out);
                return;
              }
              out.push(id);
              if (item.children && item.children.length > 0) {
                collectVisibleRowIds(item.children, id, out);
              }
            });
          }

          function renderStructure(focusTarget) {
            if (!currentData) return;
            if (!currentData.children) {
              disconnectStickyHeaderObserver();
              if (tableContainerEl) tableContainerEl.style.removeProperty('--nexus-scroll-padding-top');
              contentEl.innerHTML = "<h1>No structure data available.</h1>";
              return;
            }
            const target = focusTarget !== undefined ? focusTarget : getActiveFocusTarget();
            let html = '<table class="tree-table"><thead><tr>';
            html += '<th style="width: 40%">Name</th><th style="width: 20%">Type</th><th style="width: 20%">Description</th><th style="width: 15%">Formula</th><th style="width: 80px">Null</th><th class="actions-cell"></th>';
            html += '</tr></thead><tbody>';
            
            function renderLevel(items, levelNum, parentId) {
              items.forEach((item, index) => {
                const id = (parentId ? parentId + '-' : '') + index;
                if (filterText && !item.name.toLowerCase().includes(filterText)) {
                   if (item.children) renderLevel(item.children, levelNum + 1, id);
                   return;
                }

                const indentSpace = '<span class="indent"></span>'.repeat(levelNum);
                const rowClass = item.isLevel ? 'level-row' : '';
                
                html += '<tr class="' + rowClass + '" data-id="' + id + '">';
                
                let iconHtml = item.isLevel ? icons.level : (item.isKey ? icons.key : icons.attr);
                let iconClass = item.isLevel ? 'level-icon' : (item.isKey ? 'key-icon' : 'attr-icon');

                const itemLabel = item.name || (item.isLevel ? 'Level' : 'Attribute');
                const iconControl = !isReadOnly && !item.isLevel
                  ? \`<button type="button" class="icon \${iconClass}" data-action="toggle-key" aria-pressed="\${item.isKey ? 'true' : 'false'}" aria-label="Toggle primary key for \${esc(item.name)}">\${iconHtml}</button>\`
                  : \`<span class="icon \${iconClass}" aria-hidden="true">\${iconHtml}</span>\`;
                const nameEditableAttrs = gxA11y.editableCellAttrs(!isReadOnly, 'Name for ' + itemLabel);
                html += \`<td class="item-name-cell">\${indentSpace}\${iconControl}<span class="editable" data-field="name"\${nameEditableAttrs ? ' ' + nameEditableAttrs : ''}>\${esc(item.name)}</span></td>\`;

                const typeDisabled = isReadOnly || item.isLevel ? " readonly" : "";
                html += \`<td style="position: relative"><input type="text" list="gx-types" class="type-input" value="\${esc(item.type || '')}" data-field="type"\${typeDisabled} \${gxA11y.ariaLabelAttr('Type for ' + itemLabel)} autocomplete="off"/></td>\`;

                const descEditable = !isReadOnly && !item.isLevel;
                const descEditableAttrs = gxA11y.editableCellAttrs(descEditable, 'Description for ' + itemLabel);
                html += '<td class="editable" data-field="description"' + (descEditableAttrs ? ' ' + descEditableAttrs : '') + '>' + esc(item.description || '') + '</td>';

                const formulaEditable = !isReadOnly && !item.isLevel;
                const formulaEditableAttrs = gxA11y.editableCellAttrs(formulaEditable, 'Formula for ' + itemLabel);
                html += '<td class="editable formula-text" data-field="formula"' + (formulaEditableAttrs ? ' ' + formulaEditableAttrs : '') + '>' + esc(item.formula || '') + '</td>';

                if (item.isLevel) {
                  html += '<td></td>';
                } else {
                  const val = item.nullable || 'No';
                  html += '<td><select class="nullable-select" ' + (isReadOnly ? 'disabled ' : '') + 'data-field="nullable" ' + gxA11y.ariaLabelAttr('Nullable for ' + itemLabel) + '>' +
                      '<option value="No" ' + (val === 'No' ? 'selected' : '') + '>No</option>' +
                      '<option value="Yes" ' + (val === 'Yes' ? 'selected' : '') + '>Yes</option>' +
                      '<option value="Managed" ' + (val === 'Managed' || val === 'Compatible' ? 'selected' : '') + '>Mng</option>' +
                    '</select></td>';
                }
                html += '<td class="actions-cell">' + (!isReadOnly ? \`<button type="button" class="btn-del" data-action="delete-row" aria-label="Delete \${esc(item.name)}"><span aria-hidden="true">×</span></button>\` : '') + '</td>';
                html += '</tr>';
                
                if (item.children && item.children.length > 0) {
                  renderLevel(item.children, levelNum + 1, id);
                }
              });
            }

            renderLevel(currentData.children, 0, "");
            html += '</tbody></table>';
            disconnectStickyHeaderObserver();
            contentEl.innerHTML = html;
            syncStickyHeaderOffset();
            restoreFocus(target);
          }

          function getItemById(id) {
            const parts = id.split('-').map(Number);
            let current = currentData.children;
            let target = null;
            for (let i = 0; i < parts.length; i++) {
              target = current[parts[i]];
              if (i < parts.length - 1) current = target.children;
            }
            return target;
          }

          function updateLocalData(id, field, value) {
            if (isReadOnly) return;
            const item = getItemById(id);
            if (item) item[field] = value;
          }

          function toggleKey(id) {
            if (isReadOnly) return;
            const item = getItemById(id);
            if (item && !item.isLevel) {
              item.isKey = !item.isKey;
              renderStructure({ rowId: id, action: 'toggle-key' });
            }
          }

          function addRow(isLevel) {
            if (isReadOnly || !currentData) return;
            if (!Array.isArray(currentData.children)) currentData.children = [];
            const newItem = {
              name: isLevel ? 'NewLevel' : 'NewAttribute',
              isLevel: isLevel, isKey: false,
              type: isLevel ? '' : 'Character(20)',
              description: '', formula: '', nullable: 'No', children: []
            };
            currentData.children.push(newItem);
            const newRowId = String(currentData.children.length - 1);
            renderStructure({ rowId: newRowId, field: 'name' });
          }

          function deleteRow(id) {
            if (isReadOnly || !currentData || !Array.isArray(currentData.children)) return;
            const beforeIds = [];
            collectVisibleRowIds(currentData.children, '', beforeIds);
            const deletedIndex = beforeIds.indexOf(id);

            const parts = id.split('-').map(Number);
            let current = currentData.children;
            for (let i = 0; i < parts.length - 1; i++) {
              current = current[parts[i]].children;
            }
            current.splice(parts[parts.length - 1], 1);

            const afterIds = [];
            collectVisibleRowIds(currentData.children, '', afterIds);
            let focusTarget;
            if (afterIds.length === 0) {
              focusTarget = { elementId: 'btn-add-attr' };
            } else {
              const nextIndex = deletedIndex >= 0 && deletedIndex < afterIds.length
                ? deletedIndex
                : afterIds.length - 1;
              focusTarget = { rowId: afterIds[nextIndex], action: 'delete-row' };
            }
            renderStructure(focusTarget);
          }

          function requestSave() {
            if (isReadOnly) return;
            hideSaveError();
            setStatus('Saving...', '');
            vscode.postMessage({ command: 'save', structure: currentData });
          }
        </script>
      </body>
      </html>
    `;
  }
}
