import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { escapeHtml } from "../utils/htmlEscape";
import {
  createNonce,
  flexShellCss,
  liveRegionMarkup,
  liveRegionScript,
  messagePage,
  scriptNonceCsp,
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
        this.currentPanel = undefined;
        this.messageSubscription?.dispose();
        this.messageSubscription = undefined;
      });
    }

    this.currentPanel.webview.html = this.getHtml(
      target,
      controlName,
      this.currentPanel.webview.cspSource,
    );

    try {
      const result = await provider.callMcpTool("genexus_properties", {
        action: "get",
        name: target,
        control: controlName
      });
      if (result && !result.error) {
        const properties: unknown[] = Array.isArray(result.properties) ? result.properties : [];
        const knownProperties = new Set<string>();
        for (const p of properties) {
          const n = (p as { name?: unknown } | null)?.name;
          if (typeof n === "string") knownProperties.add(n);
        }
        this.currentPanel.webview.postMessage({ type: "update", properties });

        // One handler per show(): the panel is reused, so drop the previous
        // handler (bound to a previous target) before registering this one.
        this.messageSubscription?.dispose();
        this.messageSubscription = this.currentPanel.webview.onDidReceiveMessage(async (message) => {
          const update = parseSetPropertyMessage(message, knownProperties);
          if (!update) return;
          try {
            const setResult = await provider.callMcpTool("genexus_properties", {
              action: "set",
              name: target,
              propertyName: update.name,
              value: update.value,
              control: controlName
            });
            if (setResult?.error || setResult?.status === "Error") {
              throw setResult;
            }
            this.currentPanel?.webview.postMessage({ type: "saveSuccess", name: update.name });
          } catch (e) {
            const errorMessage = formatMcpErrorMessage("Failed to set property:", e);
            vscode.window.showErrorMessage(errorMessage);
            this.currentPanel?.webview.postMessage({
              type: "saveError",
              name: update.name,
              message: errorMessage,
            });
          }
        });
      } else {
        this.currentPanel.webview.html = messagePage(formatMcpErrorMessage("Properties Error:", result));
      }
    } catch (e) {
      this.currentPanel.webview.html = messagePage(formatMcpErrorMessage("Critical Error:", e));
    }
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
          body { font-family: var(--vscode-font-family, sans-serif); background-color: var(--vscode-editor-background); color: var(--vscode-editor-foreground); }
          .props-header { padding: 10px 10px 6px; border-bottom: 1px solid var(--vscode-panel-border, #333); }
          .props-header h3 { margin: 0; font-size: 13px; overflow-wrap: anywhere; }
          #status { margin-left: auto; font-size: 11px; opacity: 0.85; }
          #status.error { color: #f44; }
          #status.success { color: #4ec9b0; }
          #props { padding: 0 10px 10px; }
          .prop-row { display: flex; flex-wrap: wrap; gap: 4px 8px; padding: 6px 0; border-bottom: 1px solid #333; align-items: center; }
          .prop-name { flex: 1 1 120px; font-weight: bold; font-size: 11px; overflow-wrap: anywhere; }
          .prop-value { flex: 1 1 140px; min-width: 0; }
          input, select { width: 100%; background: #333; color: white; border: 1px solid #555; font-size: 11px; padding: 3px 4px; }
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
              properties.forEach(p => {
                const row = document.createElement('div');
                row.className = 'prop-row';

                const name = document.createElement('div');
                name.className = 'prop-name';
                name.innerText = p.name;

                const valContainer = document.createElement('div');
                valContainer.className = 'prop-value';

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
                  valContainer.appendChild(select);
                } else {
                  const input = document.createElement('input');
                  input.value = p.value;
                  input.addEventListener('blur', () => {
                    setStatus('Saving...', '', 'Saving ' + p.name + '...');
                    vscode.postMessage({ command: 'setProperty', name: p.name, value: input.value });
                  });
                  valContainer.appendChild(input);
                }

                row.appendChild(name);
                row.appendChild(valContainer);
                container.appendChild(row);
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
