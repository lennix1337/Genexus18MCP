import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxUriParser } from "../utils/GxUriParser";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { isMcpSuccessResponse } from "../utils/McpResponseStatus";
import { readStructurePayload } from "../utils/StructureResponse";
import { escapeHtml } from "../utils/htmlEscape";
import {
  accessibleButton,
  accessibleControlsCss,
  createNonce,
  flexShellCss,
  isRetryMessage,
  liveRegionMarkup,
  liveRegionScript,
  renderWebviewShell,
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

/**
 * Validates a dirty-state synchronization message posted by the structure webview.
 * When `isDirty` is true, a well-formed `structure` draft is required so the host
 * can offer recovery if the panel is closed before saving.
 */
export function parseDirtyStateMessage(
  message: unknown,
): { isDirty: boolean; structure?: { children: unknown[] } } | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const m = message as { command?: unknown; isDirty?: unknown; structure?: unknown };
  if (m.command !== "dirtyState") return undefined;
  if (typeof m.isDirty !== "boolean") return undefined;
  if (!m.isDirty) {
    return { isDirty: false };
  }
  const structure = m.structure as { children?: unknown } | null | undefined;
  if (typeof structure !== "object" || structure === null) return undefined;
  if (!Array.isArray(structure.children) || !structure.children.every(isStructureItem)) {
    return undefined;
  }
  return { isDirty: true, structure: structure as { children: unknown[] } };
}

export interface StructurePanelDirtyState {
  isDirty: boolean;
  draft?: { children: unknown[] };
}

export interface StructureSaveProvider {
  callMcpTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<
    | {
        status?: string;
        isError?: boolean;
        error?: string | { code?: string; message?: string; hint?: string };
      }
    | null
    | undefined
  >;
}

/**
 * Prompts the user when a dirty StructureView panel is closed and saves the
 * synced draft if the user chooses "Save Changes". Exported for testing.
 */
export async function handleDirtyStructurePanelDispose(
  objName: string,
  target: string,
  state: StructurePanelDirtyState,
  provider: StructureSaveProvider,
): Promise<"saved" | "discarded" | "clean" | "error"> {
  if (!state.isDirty || !state.draft) {
    return "clean";
  }
  const choice = await vscode.window.showWarningMessage(
    `You have unsaved structure changes for ${objName}.`,
    "Save Changes",
    "Discard",
  );
  if (choice !== "Save Changes") {
    return "discarded";
  }
  try {
    const saveResult = await provider.callMcpTool(
      "genexus_structure",
      {
        action: "update_visual",
        name: target,
        payload: state.draft,
      },
      180000,
    );
    if (isMcpSuccessResponse(saveResult)) {
      vscode.window.setStatusBarMessage(`$(check) Structure saved for ${objName}`, 3000);
      return "saved";
    }
    vscode.window.showErrorMessage(
      formatMcpErrorMessage(`Failed to save structure for ${objName}:`, saveResult),
    );
    return "error";
  } catch (e) {
    vscode.window.showErrorMessage(
      formatMcpErrorMessage(`Failed to save structure for ${objName}:`, e),
    );
    return "error";
  }
}

export class StructureView {
  private static panels = new Map<string, vscode.WebviewPanel>();

  static formatPanelTitle(objName: string, isDirty: boolean): string {
    return isDirty ? `● ${objName} - Structure` : `${objName} - Structure`;
  }

  static async show(uri: vscode.Uri | undefined, provider: GxFileSystemProvider) {
    const targetUri = uri || GxUriParser.getActiveGxUri();
    const info = targetUri ? GxUriParser.parse(targetUri) : null;
    if (!targetUri || !info || !info.name) {
      vscode.window.showErrorMessage(
        "Open or select a GeneXus object to view its visual structure.",
      );
      return;
    }

    const { name: objName, type: typeStr } = info;
    const uriKey = targetUri.toString() + ":VisualStructure";
    const target = typeStr ? `${typeStr}:${objName}` : objName;

    // Apenas Table é Read-Only. Transaction permite edição.
    const isReadOnly = typeStr === "Table";

    if (this.panels.has(uriKey)) {
      this.panels.get(uriKey)!.reveal(vscode.ViewColumn.Beside);
      return;
    }

    const panelState: StructurePanelDirtyState = { isDirty: false };

    const panel = vscode.window.createWebviewPanel(
      "gxVisualStructure",
      this.formatPanelTitle(objName, false),
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
    );

    this.panels.set(uriKey, panel);
    let disposed = false;
    let isLoading = false;

    panel.onDidDispose(() => {
      disposed = true;
      this.panels.delete(uriKey);
      if (!isReadOnly && panelState.isDirty && panelState.draft) {
        const snapshot: StructurePanelDirtyState = {
          isDirty: panelState.isDirty,
          draft: panelState.draft,
        };
        panelState.isDirty = false;
        panelState.draft = undefined;
        void handleDirtyStructurePanelDispose(objName, target, snapshot, provider);
      }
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
        const structure = readStructurePayload(result, "children");
        if (structure) {
          panel.webview.postMessage({ type: "update", structure });
        } else {
          panel.webview.html = retryableErrorPage({
            title: "Structure Load Error",
            message: formatMcpErrorMessage("Structure Error:", result?.error || result?.message ? result : "Unrecognized structure response"),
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

      if (isReadOnly) return;

      const dirtyUpdate = parseDirtyStateMessage(message);
      if (dirtyUpdate) {
        panelState.isDirty = dirtyUpdate.isDirty;
        panelState.draft = dirtyUpdate.isDirty ? dirtyUpdate.structure : undefined;
        panel.title = this.formatPanelTitle(objName, dirtyUpdate.isDirty);
        return;
      }

      const structure = parseSaveMessage(message);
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
          if (isMcpSuccessResponse(saveResult)) {
            panelState.isDirty = false;
            panelState.draft = undefined;
            panel.title = this.formatPanelTitle(objName, false);
            panel.webview.postMessage({ type: "success" });
            vscode.window.setStatusBarMessage(`$(check) Structure saved for ${objName}`, 3000);
          } else {
            panel.webview.postMessage({
              type: "error",
              message: formatMcpErrorMessage("Save failed:", saveResult),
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
    return renderWebviewShell({
      lang: "en",
      title: `${objName} - Structure`,
      csp: scriptNonceCsp(cspSource, nonce),
      styles: `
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
          .toolbar button.primary.is-dirty {
            border-color: var(--nexus-focus);
            box-shadow: inset 0 0 0 1px var(--nexus-focus);
            font-weight: 600;
          }

          .banner-region { flex: 0 0 auto; }
          .inline-banner {
            display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
            padding: 6px 12px; border-bottom: 1px solid var(--nexus-border);
            background: var(--nexus-surface); color: var(--nexus-fg); font-size: 12px;
          }
          .inline-banner[hidden] { display: none; }
          .inline-banner.confirm-banner {
            background: var(--vscode-inputValidation-warningBackground, var(--nexus-surface));
            border-bottom-color: var(--vscode-inputValidation-warningBorder, var(--nexus-border));
          }
          .inline-banner .banner-message { flex: 1 1 200px; }
          .inline-banner .banner-actions { display: flex; align-items: center; gap: 6px; }
          .inline-banner button { min-width: 24px; min-height: 24px; }

          .empty-filter-state {
            padding: 24px 16px; text-align: center; color: var(--nexus-muted-fg);
            display: flex; flex-direction: column; align-items: center; gap: 10px;
          }
          .empty-filter-state p { margin: 0; font-size: 13px; color: var(--nexus-fg); }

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
          #status.dirty { color: var(--nexus-status-warning); font-weight: 600; }

          .editable {
            display: block; width: 100%; min-width: 24px; min-height: 24px; line-height: 24px;
            box-sizing: border-box; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
            cursor: text; transition: background 0.1s;
          }
          .item-name-cell .editable { flex: 1 1 auto; width: auto; min-width: 24px; }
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
          .toolbar button:focus-visible,
          .inline-banner button:focus-visible,
          .empty-filter-state button:focus-visible {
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
      `,
      headerHtml: `
        <header class="toolbar webview-header">
          <h1 class="sr-only">${escapeHtml(objName)} Structure</h1>
          ${
            !isReadOnly
              ? '<button type="button" id="btn-add-attr"><svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M14 7v1H8v6H7V8H1V7h6V1h1v6h6z"/></svg> Attr</button><button type="button" id="btn-add-level"><svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M14.5 3H7.71l-2-2H1.5l-.5.5v11l.5.5h13l.5-.5v-9l-.5-.5zM14 12H2V2h3.29l2 2H14v8z"/></svg> Level</button>'
              : '<span class="nexus-badge readonly-badge">READ-ONLY (Edit in Transaction)</span>'
          }
          <div class="search-container">
            ${visuallyHiddenLabel("filter-input", "Filter structure items")}
            <input type="text" class="search-input" placeholder="Filter..." id="filter-input">
          </div>
          ${!isReadOnly ? '<button type="button" class="primary" id="btn-save"><svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M13.35 1H2.5l-.5.5v13l.5.5h11l.5-.5V2.65L13.35 1zM13 14H3V2h2v4h6V2h1.79L13 2.71V14zM6 5V2h4v3H6zm5 4H5v5h6V9zm-1 4H6v-3h4v3z"/></svg> Save</button>' : ""}
          <div id="status">Loading...</div>
        </header>
      `,
      bodyPrefix: `
        <div class="banner-region">
          <div id="delete-confirm-banner" class="inline-banner confirm-banner" role="alertdialog" aria-labelledby="delete-confirm-message" hidden>
            <span id="delete-confirm-message" class="banner-message"></span>
            <div class="banner-actions">
              <button type="button" id="btn-confirm-delete" class="nexus-btn nexus-btn-primary">Confirm delete</button>
              <button type="button" id="btn-cancel-delete" class="nexus-btn">Cancel</button>
            </div>
          </div>
          <div id="undo-banner" class="inline-banner" role="region" aria-label="Undo deletion" hidden>
            <span id="undo-banner-message" class="banner-message"></span>
            <div class="banner-actions">
              <button type="button" id="btn-undo-delete" class="nexus-btn">Undo</button>
              <button type="button" id="btn-dismiss-undo" class="nexus-btn" aria-label="Dismiss undo notice">Dismiss</button>
            </div>
          </div>
        </div>
        <div id="save-error-banner" class="save-error-banner" role="alert" hidden>
          <div id="save-error-message" class="save-error-message"></div>
          <div class="save-error-actions">
            ${!isReadOnly ? accessibleButton({ id: "btn-retry-save", label: "Retry Save", ariaLabel: "Retry Save for structure", className: "nexus-btn nexus-btn-primary" }) : ""}
            ${accessibleButton({ id: "btn-dismiss-error", label: "Dismiss", ariaLabel: "Dismiss save error", className: "nexus-btn" })}
          </div>
        </div>
        ${liveRegionMarkup()}
      `,
      mainClass: "table-container webview-main",
      bodyHtml: `
        <datalist id="gx-types">
          <option value="NUMERIC"></option><option value="CHARACTER"></option><option value="VARCHAR"></option>
          <option value="LONGVARCHAR"></option><option value="DATE"></option><option value="DATETIME"></option>
          <option value="BOOLEAN"></option><option value="GUID"></option><option value="IMAGE"></option>
          <option value="BLOB"></option><option value="VIDEO"></option><option value="AUDIO"></option>
        </datalist>

          <div id="content">Loading Structure...</div>
      `,
      scripts: `<script nonce="${nonce}">
          const vscode = acquireVsCodeApi();
          const isReadOnly = ${isReadOnly};
        const objName = ${JSON.stringify(objName).replace(/</g, "\\u003c")};
          let currentData = null;
          let filterText = "";
          let rawFilterText = "";
          let isDirty = false;
          let pendingDeleteId = null;
          let lastDeleted = null;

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

          const saveBtn = document.getElementById('btn-save');
          const confirmBannerEl = document.getElementById('delete-confirm-banner');
          const confirmMessageEl = document.getElementById('delete-confirm-message');
          const confirmDeleteBtn = document.getElementById('btn-confirm-delete');
          const cancelDeleteBtn = document.getElementById('btn-cancel-delete');
          const undoBannerEl = document.getElementById('undo-banner');
          const undoMessageEl = document.getElementById('undo-banner-message');
          const undoDeleteBtn = document.getElementById('btn-undo-delete');
          const dismissUndoBtn = document.getElementById('btn-dismiss-undo');

          function updateSaveButtonState() {
            if (!saveBtn) return;
            saveBtn.classList.toggle('is-dirty', isDirty);
            saveBtn.title = isDirty ? 'Save unsaved changes (Ctrl+S)' : 'Save (Ctrl+S)';
          }

          function hideDeleteConfirm() {
            pendingDeleteId = null;
            if (confirmBannerEl) confirmBannerEl.hidden = true;
          }

          function hideUndoBanner() {
            lastDeleted = null;
            if (undoBannerEl) undoBannerEl.hidden = true;
          }

          function markDirty() {
            if (isReadOnly) return;
            const wasDirty = isDirty;
            isDirty = true;
            updateSaveButtonState();
            vscode.postMessage({ command: 'dirtyState', isDirty: true, structure: currentData });
            if (!wasDirty) {
              setStatus('Unsaved changes', 'dirty', 'Unsaved changes');
            } else {
              const el = document.getElementById('status');
              if (el) {
                el.innerText = 'Unsaved changes';
                el.className = 'dirty';
              }
            }
          }

          function clearDirtyState(syncHost) {
            isDirty = false;
            updateSaveButtonState();
            if (syncHost && !isReadOnly) {
              vscode.postMessage({ command: 'dirtyState', isDirty: false });
            }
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
              hideDeleteConfirm();
              hideUndoBanner();
              clearDirtyState(false);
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
              forgetPendingRemovals();
              hideSaveError();
              hideDeleteConfirm();
              hideUndoBanner();
              clearDirtyState(false);
              setStatus('Saved', 'success', 'Structure saved');
            }
          });

          // After a save the structure on screen is the saved one.
          function forgetPendingRemovals() {
            if (!currentData) return;
            delete currentData.allowRemoval;
            const markSaved = items => (items || []).forEach(item => {
              delete item.isNew;
              markSaved(item.children);
            });
            markSaved(currentData.children);
          }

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
          function commitActiveEdit() {
            const active = document.activeElement;
            if (!active || !contentEl.contains(active) || !active.dataset || !active.dataset.field) return;
            const id = rowIdOf(active);
            if (id === null) return;
            const value = isFormControl(active) ? active.value : active.innerText;
            updateLocalData(id, active.dataset.field, value);
          }

          contentEl.addEventListener('click', event => {
            const el = event.target.closest('[data-action]');
            if (!el) return;
            if (el.dataset.action === 'clear-filter') {
              clearFilter();
              return;
            }
            const id = rowIdOf(el);
            if (id === null) return;
            if (el.dataset.action === 'toggle-key') toggleKey(id);
            else if (el.dataset.action === 'delete-row') deleteRow(id);
          });
          // Track edits live on input so dirty state and Ctrl+S reflect in-progress typing.
          contentEl.addEventListener('input', event => {
            const el = event.target;
            if (!el.dataset || !el.dataset.field) return;
            const id = rowIdOf(el);
            if (id !== null) {
              updateLocalData(id, el.dataset.field, isFormControl(el) ? el.value : el.innerText);
            }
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
          if (saveBtn) saveBtn.addEventListener('click', requestSave);
          if (confirmDeleteBtn) confirmDeleteBtn.addEventListener('click', confirmPendingDelete);
          if (cancelDeleteBtn) cancelDeleteBtn.addEventListener('click', cancelPendingDelete);
          if (undoDeleteBtn) undoDeleteBtn.addEventListener('click', undoDelete);
          if (dismissUndoBtn) dismissUndoBtn.addEventListener('click', () => {
            hideUndoBanner();
            announceLive('Undo notice dismissed.', 'polite');
          });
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
          document.addEventListener('keydown', event => {
            if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key).toLowerCase() === 's') {
              event.preventDefault();
              if (!isReadOnly) {
                commitActiveEdit();
                if (isDirty) requestSave();
              }
            } else if (event.key === 'Escape' && pendingDeleteId !== null) {
              event.preventDefault();
              cancelPendingDelete();
            }
          });

          function filterRows(text) {
            rawFilterText = String(text || '');
            filterText = rawFilterText.toLowerCase();
            renderStructure();
          }

          function clearFilter() {
            const input = document.getElementById('filter-input');
            if (input) input.value = '';
            rawFilterText = '';
            filterText = '';
            renderStructure({ elementId: 'filter-input' });
            announceLive('Filter cleared. Showing all structure items.', 'polite');
          }

          const icons = {
          key: '<svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M11.5 1a3.49 3.49 0 0 0-3.3 2.33l-.1.3L1 11.06V15h3.94l1.37-1.37.13-.53-.53-.13L5 13.06V12h1v-1H5v-1h1V9h1v1h1.06l3.11-3.11.3-.1A3.5 3.5 0 1 0 11.5 1zm0 5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>',
          attr: '<svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M1 2v12h14V2H1zm13 11H2V3h12v10zM4 5h8v1H4V5zm0 3h8v1H4V8zm0 3h5v1H4v-1z"/></svg>',
          level: '<svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M14.5 3H7.71l-2-2H1.5l-.5.5v11l.5.5h13l.5-.5v-9l-.5-.5zM14 12H2V2h3.29l2 2H14v8z"/></svg>'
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
            contentEl.innerHTML = "<p>No structure data available.</p>";
              return;
            }
            const target = focusTarget !== undefined ? focusTarget : getActiveFocusTarget();
            let renderedCount = 0;
            let rowsHtml = '';

            function renderLevel(items, levelNum, parentId) {
              items.forEach((item, index) => {
                const id = (parentId ? parentId + '-' : '') + index;
                if (filterText && !String(item.name || '').toLowerCase().includes(filterText)) {
                   if (item.children) renderLevel(item.children, levelNum + 1, id);
                   return;
                }
                renderedCount++;

                const indentSpace = '<span class="indent" aria-hidden="true"></span>'.repeat(levelNum);
                const rowClass = item.isLevel ? 'level-row' : '';

                rowsHtml += '<tr class="' + rowClass + '" data-id="' + id + '">';

                let iconHtml = item.isLevel ? icons.level : (item.isKey ? icons.key : icons.attr);
                let iconClass = item.isLevel ? 'level-icon' : (item.isKey ? 'key-icon' : 'attr-icon');

                const itemLabel = item.name || (item.isLevel ? 'Level' : 'Attribute');
                const rowDepth = levelNum + 1;
                const rowSemanticsText = item.isLevel
                  ? 'Level, depth ' + rowDepth + ': '
                  : (isReadOnly && item.isKey
                    ? 'Primary key attribute, depth ' + rowDepth + ': '
                    : 'Attribute, depth ' + rowDepth + ': ');
                const rowSemantics = gxA11y.srOnlySpan(rowSemanticsText);
                const iconControl = !isReadOnly && !item.isLevel
                  ? \`<button type="button" class="icon \${iconClass}" data-action="toggle-key" aria-pressed="\${item.isKey ? 'true' : 'false'}" aria-label="Toggle primary key for \${esc(item.name)}">\${iconHtml}</button>\`
                  : \`<span class="icon \${iconClass}" aria-hidden="true">\${iconHtml}</span>\`;
                const nameEditableAttrs = gxA11y.editableCellAttrs(!isReadOnly, 'Name for ' + itemLabel);
                rowsHtml += \`<td class="item-name-cell">\${indentSpace}\${iconControl}\${rowSemantics}<span class="editable" data-field="name"\${nameEditableAttrs ? ' ' + nameEditableAttrs : ''}>\${esc(item.name)}</span></td>\`;

                const typeDisabled = isReadOnly || item.isLevel ? " readonly" : "";
                rowsHtml += \`<td style="position: relative"><input type="text" list="gx-types" class="type-input" value="\${esc(item.type || '')}" data-field="type"\${typeDisabled} \${gxA11y.ariaLabelAttr('Type for ' + itemLabel)} autocomplete="off"/></td>\`;

                const descEditable = !isReadOnly && !item.isLevel;
                const descEditableAttrs = gxA11y.editableCellAttrs(descEditable, 'Description for ' + itemLabel);
                rowsHtml += '<td><span class="editable" data-field="description"' + (descEditableAttrs ? ' ' + descEditableAttrs : '') + '>' + esc(item.description || '') + '</span></td>';

                const formulaEditable = !isReadOnly && !item.isLevel;
                const formulaEditableAttrs = gxA11y.editableCellAttrs(formulaEditable, 'Formula for ' + itemLabel);
                rowsHtml += '<td><span class="editable formula-text" data-field="formula"' + (formulaEditableAttrs ? ' ' + formulaEditableAttrs : '') + '>' + esc(item.formula || '') + '</span></td>';

                if (item.isLevel) {
                  rowsHtml += '<td></td>';
                } else {
                  const val = item.nullable || 'No';
                  rowsHtml += '<td><select class="nullable-select" ' + (isReadOnly ? 'disabled ' : '') + 'data-field="nullable" ' + gxA11y.ariaLabelAttr('Nullable for ' + itemLabel) + '>' +
                      '<option value="No" ' + (val === 'No' ? 'selected' : '') + '>No</option>' +
                      '<option value="Yes" ' + (val === 'Yes' ? 'selected' : '') + '>Yes</option>' +
                      '<option value="Managed" ' + (val === 'Managed' || val === 'Compatible' ? 'selected' : '') + '>Mng</option>' +
                    '</select></td>';
                }
                rowsHtml += '<td class="actions-cell">' + (!isReadOnly ? \`<button type="button" class="btn-del" data-action="delete-row" aria-label="Delete \${esc(item.name)}"><span aria-hidden="true">×</span></button>\` : '') + '</td>';
                rowsHtml += '</tr>';

                if (item.children && item.children.length > 0) {
                  renderLevel(item.children, levelNum + 1, id);
                }
              });
            }

            renderLevel(currentData.children, 0, "");
            disconnectStickyHeaderObserver();

            if (filterText && currentData.children.length > 0 && renderedCount === 0) {
              if (tableContainerEl) tableContainerEl.style.removeProperty('--nexus-scroll-padding-top');
              contentEl.innerHTML =
                '<div class="empty-filter-state" role="status">' +
                '<p>No structure items match &quot;' + esc(rawFilterText) + '&quot;.</p>' +
                '<button type="button" id="btn-clear-filter" class="nexus-btn" data-action="clear-filter">Clear filter</button>' +
                '</div>';
              announceLive('No structure items match "' + rawFilterText + '".', 'polite');
              restoreFocus(target);
              return;
            }

            let html = '<table class="tree-table"><caption class="sr-only">' + esc(objName) + ' structure</caption><thead><tr>';
            html += '<th scope="col" style="width: 40%">Name</th><th scope="col" style="width: 20%">Type</th><th scope="col" style="width: 20%">Description</th><th scope="col" style="width: 15%">Formula</th><th scope="col" style="width: 80px">Null</th><th class="actions-cell" scope="col"><span class="sr-only">Actions</span></th>';
            html += '</tr></thead><tbody>' + rowsHtml + '</tbody></table>';
            contentEl.innerHTML = html;
            syncStickyHeaderOffset();
            restoreFocus(target);
          }

          function getItemById(id) {
            const parts = id.split('-').map(Number);
            let current = currentData.children;
            let target = null;
            for (let i = 0; i < parts.length; i++) {
              if (!Array.isArray(current) || !current[parts[i]]) return null;
              target = current[parts[i]];
              if (i < parts.length - 1) current = target.children;
            }
            return target;
          }

          function updateLocalData(id, field, value) {
            if (isReadOnly) return;
            const item = getItemById(id);
            if (!item) return;
            const prev = item[field] == null ? '' : String(item[field]);
            const next = value == null ? '' : String(value);
            if (prev === next) return;
            hideDeleteConfirm();
            hideUndoBanner();
            item[field] = value;
            markDirty();
          }

          function toggleKey(id) {
            if (isReadOnly) return;
            const item = getItemById(id);
            if (item && !item.isLevel) {
              hideDeleteConfirm();
              hideUndoBanner();
              item.isKey = !item.isKey;
              markDirty();
              renderStructure({ rowId: id, action: 'toggle-key' });
            }
          }

          function addRow(isLevel) {
            if (isReadOnly || !currentData) return;
            if (!Array.isArray(currentData.children)) currentData.children = [];
            hideDeleteConfirm();
            hideUndoBanner();
            const newItem = {
              name: isLevel ? 'NewLevel' : 'NewAttribute',
              isLevel: isLevel, isKey: false,
              type: isLevel ? '' : 'Character(20)',
              description: '', formula: '', nullable: 'No', children: [], isNew: true
            };
            currentData.children.push(newItem);
            markDirty();
            const newRowId = String(currentData.children.length - 1);
            renderStructure({ rowId: newRowId, field: 'name' });
          }

          function showDeleteConfirm(id, item) {
            const childCount = Array.isArray(item.children) ? item.children.length : 0;
            const label = item.name || 'Level';
            const msg = 'Delete level "' + label + '" and its ' + childCount + (childCount === 1 ? ' child item?' : ' child items?');
            pendingDeleteId = id;
            hideUndoBanner();
            if (confirmMessageEl) confirmMessageEl.textContent = msg;
            if (confirmBannerEl) confirmBannerEl.hidden = false;
            announceLive(msg, 'assertive');
            if (confirmDeleteBtn) confirmDeleteBtn.focus();
          }

          function confirmPendingDelete() {
            if (pendingDeleteId === null) return;
            const id = pendingDeleteId;
            hideDeleteConfirm();
            performDeleteRow(id);
          }

          function cancelPendingDelete() {
            const id = pendingDeleteId;
            hideDeleteConfirm();
            announceLive('Deletion cancelled.', 'polite');
            if (id !== null) {
              restoreFocus({ rowId: id, action: 'delete-row' });
            }
          }

          function deleteRow(id) {
            if (isReadOnly || !currentData || !Array.isArray(currentData.children)) return;
            const item = getItemById(id);
            if (!item) return;
            if (item.isLevel && Array.isArray(item.children) && item.children.length > 0) {
              showDeleteConfirm(id, item);
              return;
            }
            hideDeleteConfirm();
            performDeleteRow(id);
          }

          function performDeleteRow(id) {
            if (isReadOnly || !currentData || !Array.isArray(currentData.children)) return;
            const beforeIds = [];
            collectVisibleRowIds(currentData.children, '', beforeIds);
            const deletedIndex = beforeIds.indexOf(id);

            const parts = id.split('-').map(Number);
            let current = currentData.children;
            for (let i = 0; i < parts.length - 1; i++) {
              if (!current[parts[i]] || !Array.isArray(current[parts[i]].children)) return;
              current = current[parts[i]].children;
            }
            const removeAt = parts[parts.length - 1];
            const removed = current[removeAt];
            if (!removed) return;

            const wasDirty = isDirty;
            const childCount = Array.isArray(removed.children) ? removed.children.length : 0;
            lastDeleted = {
              item: JSON.parse(JSON.stringify(removed)),
              parentPath: parts.slice(0, -1),
              index: removeAt,
              wasDirty: wasDirty,
              rowId: id,
              allowRemoval: currentData.allowRemoval,
            };

            current.splice(removeAt, 1);
            // The server only drops a saved member when the save says so.
            if (!removed.isNew) currentData.allowRemoval = true;
            markDirty();

            const itemLabel = removed.name || (removed.isLevel ? 'Level' : 'Attribute');
            const undoMsg = childCount > 0
              ? 'Deleted level "' + itemLabel + '" and ' + childCount + (childCount === 1 ? ' child item.' : ' child items.')
              : 'Deleted "' + itemLabel + '".';
            if (undoMessageEl) undoMessageEl.textContent = undoMsg;
            if (undoBannerEl) undoBannerEl.hidden = false;
            announceLive(undoMsg + ' Undo available.', 'polite');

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

          function undoDelete() {
            if (isReadOnly || !lastDeleted || !currentData || !Array.isArray(currentData.children)) return;
            const snapshot = lastDeleted;
            hideUndoBanner();

            let targetList = currentData.children;
            for (let i = 0; i < snapshot.parentPath.length; i++) {
              const parent = targetList[snapshot.parentPath[i]];
              if (!parent || !Array.isArray(parent.children)) break;
              targetList = parent.children;
            }
            const insertAt = Math.min(snapshot.index, targetList.length);
            targetList.splice(insertAt, 0, snapshot.item);
            currentData.allowRemoval = snapshot.allowRemoval;

            const restoredName = snapshot.item.name || (snapshot.item.isLevel ? 'Level' : 'Attribute');
            if (snapshot.wasDirty) {
              markDirty();
            } else {
              clearDirtyState(true);
              setStatus('Loaded', 'success', 'Restored ' + restoredName + '.');
            }
            if (snapshot.wasDirty) {
              announceLive('Restored ' + restoredName + '.', 'polite');
            }
            renderStructure({ rowId: snapshot.rowId, action: 'delete-row' });
          }

          function requestSave() {
            if (isReadOnly) return;
            hideSaveError();
            hideDeleteConfirm();
            hideUndoBanner();
            setStatus('Saving...', '', 'Saving structure...');
            vscode.postMessage({ command: 'save', structure: currentData });
          }
      </script>`,
    });
  }
}
