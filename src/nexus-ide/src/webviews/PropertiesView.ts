import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { escapeHtml } from "../utils/htmlEscape";
import {
  accessibleControlsCss,
  createNonce,
  flexShellCss,
  isRetryMessage,
  liveRegionMarkup,
  liveRegionScript,
  retryableErrorPage,
  scriptNonceCsp,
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
        if (result && !result.error) {
          const properties: unknown[] = Array.isArray(result.properties) ? result.properties : [];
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
        if (setResult?.error || setResult?.status === "Error") {
          throw setResult;
        }
        panel.webview.postMessage({ type: "saveSuccess", name: update.name });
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
    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta http-equiv="Content-Security-Policy" content="${scriptNonceCsp(cspSource, nonce)}">
        <style>
          ${flexShellCss()}
          ${webviewBaseStyles()}
          ${accessibleControlsCss()}
          .props-header { padding: 10px 10px 6px; border-bottom: 1px solid var(--nexus-border); }
          .props-header h3 { margin: 0; font-size: 13px; overflow-wrap: anywhere; }
          #status { margin-left: auto; font-size: 12px; color: var(--nexus-muted-fg); }
          #status.error { color: var(--nexus-status-error); }
          #status.success { color: var(--nexus-status-success); }
          #props { padding: 0 10px 10px; }
          .prop-row { display: flex; flex-wrap: wrap; gap: 4px 8px; padding: 6px 0; border-bottom: 1px solid var(--nexus-border); align-items: center; }
          .prop-name { flex: 1 1 120px; font-weight: bold; font-size: 12px; color: var(--nexus-fg); overflow-wrap: anywhere; cursor: pointer; }
          .prop-value { flex: 1 1 140px; min-width: 0; }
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
        </style>
      </head>
      <body>
        <div class="webview-header props-header">
          <h3>${escapeHtml(controlName || target)}</h3>
          <div id="status">Loading...</div>
        </div>
        ${liveRegionMarkup()}
        <div id="props" class="webview-main">Loading...</div>
        <script nonce="${nonce}">
          const vscode = acquireVsCodeApi();
          ${webviewA11yClientScript()}
          ${liveRegionScript()}

          function setStatus(text, type, announceText) {
            const el = document.getElementById('status');
            if (el) {
              el.innerText = text;
              el.className = type || '';
            }
            announceLive(announceText || text, type === 'error' ? 'assertive' : 'polite');
          }

          announceLive('Loading properties...', 'polite');

          window.addEventListener('message', event => {
            const data = event.data;
            if (data.type === 'update') {
              const container = document.getElementById('props');
              container.innerHTML = '';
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
                if (p.options) {
                  const select = document.createElement('select');
                  p.options.forEach(opt => {
                    const o = document.createElement('option');
                    o.value = opt;
                    o.innerText = opt;
                    if (opt === p.value) o.selected = true;
                    select.appendChild(o);
                  });
                  select.addEventListener('change', () => {
                    setStatus('Saving...', '', 'Saving ' + p.name + '...');
                    vscode.postMessage({ command: 'setProperty', name: p.name, value: select.value });
                  });
                  control = select;
                } else {
                  const input = document.createElement('input');
                  input.value = p.value ?? '';
                  input.addEventListener('blur', () => {
                    setStatus('Saving...', '', 'Saving ' + p.name + '...');
                    vscode.postMessage({ command: 'setProperty', name: p.name, value: input.value });
                  });
                  control = input;
                }

                container.appendChild(gxA11y.createLabeledPropertyRow(controlId, p.name, control));
              });
              setStatus('Loaded', 'success', properties.length + (properties.length === 1 ? ' property loaded.' : ' properties loaded.'));
            } else if (data.type === 'saveSuccess') {
              setStatus('Saved', 'success', data.name ? 'Saved ' + data.name : 'Saved');
            } else if (data.type === 'saveError') {
              setStatus('Error', 'error', data.message || (data.name ? 'Failed to save ' + data.name : 'Save failed'));
            } else if (data.type === 'error') {
              setStatus('Error', 'error', data.message || 'Failed to load properties');
            }
          });
        </script>
      </body>
      </html>
    `;
  }
}
