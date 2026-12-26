import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { unwrapMcpResponsePayload } from "../utils/McpResponseEnvelope";
import { isMcpSuccessResponse } from "../utils/McpResponseStatus";
import { escapeHtml } from "../utils/htmlEscape";
import {
  accessibleControlsCss,
  createNonce,
  flexShellCss,
  isRetryMessage,
  liveRegionMarkup,
  liveRegionScript,
  renderWebviewShell,
  retryableErrorPage,
  scriptNonceCsp,
  visuallyHiddenLabel,
  webviewBaseStyles,
  webviewA11yClientScript,
} from "../utils/webviewHtml";

/**
 * Validates a message posted by the properties webview. Returns the property
 * update to forward, or undefined if the message is malformed or names a
 * property the panel was not shown.
 */
export function parseSetPropertyMessage(
  message: unknown,
  knownProperties: ReadonlySet<string>,
): { name: string; value: string } | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const m = message as { command?: unknown; name?: unknown; value?: unknown };
  if (m.command !== "setProperty") return undefined;
  if (typeof m.name !== "string" || !knownProperties.has(m.name)) return undefined;
  if (typeof m.value !== "string") return undefined;
  return { name: m.name, value: m.value };
}

export class PropertiesView {
  private static currentPanel: vscode.WebviewPanel | undefined;
  private static messageSubscription: vscode.Disposable | undefined;
  private static activeSessionId = 0;

  static async show(target: string, controlName: string | null, provider: GxFileSystemProvider) {
    const column = vscode.window.activeTextEditor ? vscode.window.activeTextEditor.viewColumn : undefined;

    if (this.currentPanel) {
      this.currentPanel.reveal(column);
    } else {
      this.currentPanel = vscode.window.createWebviewPanel(
        "gxProperties",
        "GX Properties",
        vscode.ViewColumn.Three,
        { enableScripts: true, localResourceRoots: [] }
      );
      this.currentPanel.onDidDispose(() => {
        this.activeSessionId++;
        this.currentPanel = undefined;
        this.messageSubscription?.dispose();
        this.messageSubscription = undefined;
      });
    }

    const panel = this.currentPanel;
    const sessionId = ++this.activeSessionId;
    let isLoading = false;
    let knownProperties = new Set<string>();

    const loadProperties = async () => {
      if (isLoading || this.activeSessionId !== sessionId || this.currentPanel !== panel) {
        return;
      }
      isLoading = true;
      knownProperties = new Set<string>();
      panel.webview.html = this.getHtml(target, controlName, panel.webview.cspSource);

      try {
        const result = await provider.callMcpTool("genexus_properties", {
          action: "get",
          name: target,
          control: controlName,
        });
        if (this.activeSessionId !== sessionId || this.currentPanel !== panel) {
          return;
        }
        const payload = unwrapMcpResponsePayload(result);
        if (payload && Array.isArray(payload.properties)) {
          const properties: unknown[] = payload.properties;
          const nextKnown = new Set<string>();
          for (const p of properties) {
            const n = (p as { name?: unknown } | null)?.name;
            if (typeof n === "string") nextKnown.add(n);
          }
          knownProperties = nextKnown;
          panel.webview.postMessage({ type: "update", properties });
        } else {
          panel.webview.html = retryableErrorPage({
            title: "Properties Load Error",
            message: formatMcpErrorMessage("Properties Error:", result || "Unknown error"),
            cspSource: panel.webview.cspSource,
          });
        }
      } catch (e) {
        if (this.activeSessionId === sessionId && this.currentPanel === panel) {
          panel.webview.html = retryableErrorPage({
            title: "Properties Load Error",
            message: formatMcpErrorMessage("Critical Error:", e),
            cspSource: panel.webview.cspSource,
          });
        }
      } finally {
        isLoading = false;
      }
    };

    // One handler per show(): the panel is reused, so drop the previous
    // handler (bound to a previous target) before registering this one.
    this.messageSubscription?.dispose();
    this.messageSubscription = panel.webview.onDidReceiveMessage(async (message) => {
      if (isRetryMessage(message)) {
        await loadProperties();
        return;
      }

      const update = parseSetPropertyMessage(message, knownProperties);
      if (!update) return;
      try {
        const setResult = await provider.callMcpTool("genexus_properties", {
          action: "set",
          name: target,
          propertyName: update.name,
          value: update.value,
          control: controlName,
        });
        if (this.activeSessionId !== sessionId || this.currentPanel !== panel) {
          return;
        }
        if (!isMcpSuccessResponse(setResult)) {
          throw setResult || new Error("Property update failed.");
        }
        panel.webview.postMessage({
            type: "saveSuccess",
            name: update.name,
            value: update.value,
          });
      } catch (e) {
        const errorMessage = formatMcpErrorMessage("Failed to set property:", e);
        vscode.window.showErrorMessage(errorMessage);
        if (this.activeSessionId === sessionId && this.currentPanel === panel) {
          panel.webview.postMessage({
            type: "saveError",
            name: update.name,
            message: errorMessage,
          });
        }
      }
    });

    await loadProperties();
  }

  /** Exported for testing. */
  static getHtml(target: string, controlName: string | null, cspSource: string, nonce = createNonce()): string {
    const headingText = controlName || target;
    return renderWebviewShell({
      lang: "en",
      title: `${headingText} - Properties`,
      csp: scriptNonceCsp(cspSource, nonce),
      styles: `
        ${flexShellCss()}
        ${webviewBaseStyles()}
        ${accessibleControlsCss()}
        .props-header { padding: 10px 10px 6px; border-bottom: 1px solid var(--nexus-border); }
        .props-header h1 { margin: 0; font-size: 13px; overflow-wrap: anywhere; }
        .props-search-container { flex: 1 1 140px; min-width: 120px; max-width: 260px; }
        #status { margin-left: auto; font-size: 12px; color: var(--nexus-muted-fg); }
        #status.error { color: var(--nexus-status-error); }
        #status.success { color: var(--nexus-status-success); }
        #props { padding: 0 10px 10px; }
        .prop-row { display: flex; flex-wrap: wrap; gap: 4px 8px; padding: 6px 0; border-bottom: 1px solid var(--nexus-border); align-items: center; }
        .prop-row[hidden] { display: none; }
        .prop-row.prop-row-error input,
        .prop-row.prop-row-error select {
          border-color: var(--vscode-inputValidation-errorBorder, var(--nexus-status-error));
        }
        .prop-name { flex: 1 1 120px; font-weight: bold; font-size: 12px; color: var(--nexus-fg); overflow-wrap: anywhere; cursor: pointer; }
        .prop-value { flex: 1 1 140px; min-width: 0; }
        .prop-error {
          flex: 1 0 100%;
          font-size: 11px;
          color: var(--nexus-status-error);
          margin-top: 2px;
          overflow-wrap: anywhere;
        }
        .prop-error[hidden] { display: none; }
        .empty-filter-state {
          padding: 20px 12px;
          text-align: center;
          color: var(--nexus-muted-fg);
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 10px;
        }
        .empty-filter-state[hidden] { display: none; }
        .empty-filter-state p { margin: 0; font-size: 12px; color: var(--nexus-fg); }
        input, select {
          width: 100%; box-sizing: border-box;
          background: var(--nexus-input-bg); color: var(--nexus-input-fg);
          border: 1px solid var(--nexus-input-border);
          padding: 3px 6px; border-radius: 2px; font-family: inherit; font-size: 12px;
        }
        input:focus, select:focus {
          border-color: var(--nexus-focus);
          outline: 1px solid var(--nexus-focus);
          outline-offset: -1px;
        }
        .empty-filter-state button { min-width: 24px; min-height: 24px; }
        .empty-filter-state button:focus-visible {
          outline: 2px solid var(--vscode-focusBorder);
          outline-offset: 2px;
        }
      `,
      headerHtml: `
        <header class="webview-header props-header">
          <h1>${escapeHtml(headingText)}</h1>
          <div class="props-search-container">
            ${visuallyHiddenLabel("prop-filter-input", "Filter properties")}
            <input type="text" id="prop-filter-input" placeholder="Filter properties...">
          </div>
          <div id="status">Loading...</div>
        </header>
      `,
      bodyPrefix: liveRegionMarkup(),
      mainId: "props",
      mainClass: "webview-main",
      bodyHtml: "Loading...",
      scripts: `<script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        ${webviewA11yClientScript()}
        ${liveRegionScript()}

        const filterInputEl = document.getElementById('prop-filter-input');
        let propertyEntries = new Map();
        let orderedEntries = [];
        let emptyFilterEl = null;
        let emptyFilterMsgEl = null;
        let lastFilterEmpty = false;

        function setStatus(text, type, announceText) {
          const el = document.getElementById('status');
          if (el) {
            el.innerText = text;
            el.className = type || '';
          }
          announceLive(announceText || text, type === 'error' ? 'assertive' : 'polite');
        }

        function clearRowError(entry) {
          if (!entry) return;
          entry.row.classList.remove('prop-row-error');
          entry.control.removeAttribute('aria-invalid');
          entry.control.removeAttribute('aria-describedby');
          entry.errorEl.textContent = '';
          entry.errorEl.hidden = true;
        }

        function showRowError(entry, message) {
          if (!entry) return;
          entry.row.classList.add('prop-row-error');
          entry.control.setAttribute('aria-invalid', 'true');
          entry.control.setAttribute('aria-describedby', entry.errorEl.id);
          entry.errorEl.textContent = message;
          entry.errorEl.hidden = false;
        }

        function commitPropertyChange(entry) {
          const nextValue = String(entry.control.value ?? '');
          if (nextValue === entry.confirmedValue) {
            return;
          }
          if (entry.pendingValue !== undefined && nextValue === entry.pendingValue) {
            return;
          }
          clearRowError(entry);
          entry.pendingValue = nextValue;
          setStatus('Saving...', '', 'Saving ' + entry.name + '...');
          vscode.postMessage({ command: 'setProperty', name: entry.name, value: nextValue });
        }

        function applyPropertyFilter(announceEmpty) {
          const rawQuery = filterInputEl ? String(filterInputEl.value || '') : '';
          const query = rawQuery.trim().toLowerCase();
          if (orderedEntries.length === 0) return;

          let visibleCount = 0;
          orderedEntries.forEach(entry => {
            const matches = !query || entry.name.toLowerCase().includes(query);
            entry.row.hidden = !matches;
            if (matches) visibleCount++;
          });

          if (emptyFilterEl && emptyFilterMsgEl) {
            const isEmpty = Boolean(query) && visibleCount === 0;
            emptyFilterEl.hidden = !isEmpty;
            if (isEmpty) {
              const msg = 'No properties match "' + rawQuery + '".';
              emptyFilterMsgEl.textContent = msg;
              if (announceEmpty && !lastFilterEmpty) {
                announceLive(msg, 'polite');
              }
            }
            lastFilterEmpty = isEmpty;
          }
        }

        function clearPropertyFilter() {
          if (filterInputEl) filterInputEl.value = '';
          lastFilterEmpty = false;
          applyPropertyFilter(false);
          if (filterInputEl) filterInputEl.focus();
          announceLive('Filter cleared. Showing all properties.', 'polite');
        }

        if (filterInputEl) {
          filterInputEl.addEventListener('input', () => applyPropertyFilter(true));
        }

        announceLive('Loading properties...', 'polite');

        window.addEventListener('message', event => {
          const data = event.data;
          if (data.type === 'update') {
            const container = document.getElementById('props');
            container.innerHTML = '';
            propertyEntries = new Map();
            orderedEntries = [];
            emptyFilterEl = null;
            emptyFilterMsgEl = null;
            lastFilterEmpty = false;

            const properties = Array.isArray(data.properties) ? data.properties : [];
            if (properties.length === 0) {
              const empty = document.createElement('p');
              empty.innerText = 'No properties available.';
              container.appendChild(empty);
              setStatus('Empty', '', 'No properties available.');
              return;
            }
            properties.forEach((p, index) => {
              const controlId = gxA11y.createControlId('prop', p.name, index);
              let control;
              let confirmedValue;
              if (p.options) {
                const select = document.createElement('select');
                p.options.forEach(opt => {
                  const o = document.createElement('option');
                  o.value = opt;
                  o.innerText = opt;
                  if (opt === p.value) o.selected = true;
                  select.appendChild(o);
                });
                confirmedValue = String(select.value ?? '');
                control = select;
              } else {
                const input = document.createElement('input');
                input.value = p.value ?? '';
                confirmedValue = String(input.value ?? '');
                control = input;
              }

              const row = gxA11y.createLabeledPropertyRow(controlId, p.name, control);
              const errorEl = document.createElement('div');
              errorEl.id = controlId + '-error';
              errorEl.className = 'prop-error';
              errorEl.hidden = true;
              row.appendChild(errorEl);

              const entry = {
                name: p.name,
                control,
                row,
                errorEl,
                confirmedValue,
                pendingValue: undefined,
              };
              propertyEntries.set(p.name, entry);
              orderedEntries.push(entry);

              if (p.options) {
                control.addEventListener('change', () => {
                  clearRowError(entry);
                  commitPropertyChange(entry);
                });
              } else {
                control.addEventListener('input', () => clearRowError(entry));
                control.addEventListener('blur', () => commitPropertyChange(entry));
                control.addEventListener('keydown', keyEvent => {
                  if (keyEvent.key === 'Enter') {
                    keyEvent.preventDefault();
                    commitPropertyChange(entry);
                  }
                });
              }

              container.appendChild(row);
            });

            emptyFilterEl = document.createElement('div');
            emptyFilterEl.className = 'empty-filter-state';
            emptyFilterEl.setAttribute('role', 'status');
            emptyFilterEl.hidden = true;
            emptyFilterMsgEl = document.createElement('p');
            const clearBtn = document.createElement('button');
            clearBtn.type = 'button';
            clearBtn.id = 'btn-clear-prop-filter';
            clearBtn.className = 'nexus-btn';
            clearBtn.textContent = 'Clear filter';
            clearBtn.addEventListener('click', clearPropertyFilter);
            emptyFilterEl.appendChild(emptyFilterMsgEl);
            emptyFilterEl.appendChild(clearBtn);
            container.appendChild(emptyFilterEl);

            applyPropertyFilter(false);
            setStatus('Loaded', 'success', properties.length + (properties.length === 1 ? ' property loaded.' : ' properties loaded.'));
          } else if (data.type === 'saveSuccess') {
            const entry = data.name ? propertyEntries.get(data.name) : undefined;
            if (entry) {
              const confirmed = data.value !== undefined
                ? String(data.value)
                : (entry.pendingValue !== undefined ? entry.pendingValue : String(entry.control.value ?? ''));
              entry.confirmedValue = confirmed;
              entry.pendingValue = undefined;
              clearRowError(entry);
            }
            setStatus('Saved', 'success', data.name ? 'Saved ' + data.name : 'Saved');
          } else if (data.type === 'saveError') {
            const entry = data.name ? propertyEntries.get(data.name) : undefined;
            const errorText = data.message || (data.name ? 'Failed to save ' + data.name : 'Save failed');
            if (entry) {
              entry.control.value = entry.confirmedValue;
              entry.pendingValue = undefined;
              showRowError(entry, errorText);
            }
            setStatus('Error', 'error', errorText);
          } else if (data.type === 'error') {
            setStatus('Error', 'error', data.message || 'Failed to load properties');
          }
        });
      </script>`,
    });
  }
}
