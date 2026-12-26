import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxUriParser } from "../utils/GxUriParser";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { escapeHtml } from "../utils/htmlEscape";
import { readStructurePayload } from "../utils/StructureResponse";
import {
  createNonce,
  flexShellCss,
  isRetryMessage,
  liveRegionMarkup,
  liveRegionScript,
  renderWebviewShell,
  retryableErrorPage,
  scriptNonceCsp,
  webviewBaseStyles,
} from "../utils/webviewHtml";

export class IndexView {
  private static panels = new Map<string, vscode.WebviewPanel>();

  static async show(uri: vscode.Uri, provider: GxFileSystemProvider) {
    const info = GxUriParser.parse(uri);
    if (!info) return;

    const { name: objName, type: typeStr } = info;
    const uriKey = uri.toString() + ":VisualIndexes";
    const target = typeStr ? `${typeStr}:${objName}` : objName;

    if (this.panels.has(uriKey)) {
      this.panels.get(uriKey)!.reveal(vscode.ViewColumn.Beside);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "gxVisualIndexes",
      `${objName} - Indexes`,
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

    const loadIndexes = async () => {
      if (isLoading || disposed) return;
      isLoading = true;
      panel.webview.html = this.getHtml(objName, panel.webview.cspSource);

      try {
        const result = await provider.callMcpTool("genexus_structure", {
          action: "get_indexes",
          name: target,
        });
        if (disposed) return;
        const data = readStructurePayload(result, "indexes");
        if (data) {
          panel.webview.postMessage({ type: "update", data });
        } else {
          panel.webview.html = retryableErrorPage({
            title: "Indexes Load Error",
            message: formatMcpErrorMessage("Indexes Error:", result?.error || result?.message ? result : "Unrecognized indexes response"),
            cspSource: panel.webview.cspSource,
          });
        }
      } catch (e) {
        if (!disposed) {
          panel.webview.html = retryableErrorPage({
            title: "Indexes Load Error",
            message: formatMcpErrorMessage("Indexes Error:", e),
            cspSource: panel.webview.cspSource,
          });
        }
      } finally {
        isLoading = false;
      }
    };

    panel.webview.onDidReceiveMessage(async (message) => {
      if (isRetryMessage(message)) {
        await loadIndexes();
      }
    });

    await loadIndexes();
  }

  /** Exported for testing. */
  static getHtml(objName: string, cspSource: string, nonce = createNonce()): string {
    return renderWebviewShell({
      lang: "en",
      title: `Indexes for ${objName}`,
      csp: scriptNonceCsp(cspSource, nonce),
      styles: `
        ${flexShellCss()}
        ${webviewBaseStyles()}
        .toolbar { background: var(--nexus-surface); padding: 10px 15px; border-bottom: 1px solid var(--nexus-border); font-weight: 600; }
        .toolbar h1 { margin: 0; font-size: inherit; font-weight: inherit; }

        .table-container { flex: 1 1 auto; min-height: 0; overflow: auto; }
        .tree-table { width: 100%; min-width: 480px; border-collapse: collapse; }
        .tree-table th {
          text-align: left; background: var(--nexus-surface); color: var(--nexus-fg); padding: 10px;
          border-bottom: 1px solid var(--nexus-border); border-right: 1px solid var(--nexus-border);
          font-weight: 600; position: sticky; top: 0; z-index: 10;
        }
        .tree-table td { padding: 10px; border-bottom: 1px solid var(--nexus-border); border-right: 1px solid var(--nexus-border); vertical-align: top; }
        .tree-table tr:hover { background-color: var(--nexus-hover-bg); }

        .index-name { font-weight: bold; display: flex; align-items: center; gap: 8px; }
        .primary-key { color: var(--nexus-icon-key); }
        .attr-list { margin: 0; padding: 0; list-style: none; }
        .attr-item { padding: 4px 0; border-bottom: 1px solid var(--nexus-border); display: flex; justify-content: space-between; }
        .attr-item:last-child { border-bottom: none; }
        .order-tag { font-size: 11px; color: var(--nexus-fg); background: var(--nexus-surface); border: 1px solid var(--nexus-border); padding: 1px 5px; border-radius: 2px; }
        .prop-tag { margin-right: 4px; }
        .prop-tag-unique { background-color: var(--nexus-bg); color: var(--nexus-status-success); border: 1px solid var(--nexus-status-success); }
        .error-heading { padding: 20px; }
      `,
      headerHtml: `<header class="toolbar webview-header"><h1>Indexes for ${escapeHtml(objName)}</h1></header>`,
      bodyPrefix: liveRegionMarkup(),
      mainClass: "table-container webview-main",
      bodyHtml: `<div id="content">Loading Indexes...</div>`,
      scripts: `<script nonce="${nonce}">
        ${liveRegionScript()}
        const objName = ${JSON.stringify(objName).replace(/</g, "\\u003c")};

        function esc(v) {
          return String(v == null ? '' : v)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        }

        announceLive('Loading indexes...', 'polite');

        window.addEventListener('message', event => {
          const data = event.data;
          if (data.type === 'update') {
            renderIndexes(data.data);
          } else if (data.type === 'error') {
            document.getElementById('content').innerHTML = '<h2 class="nexus-error error-heading">Error: ' + esc(data.message) + '</h2>';
            announceLive('Error: ' + (data.message || 'Failed to load indexes'), 'assertive');
          }
        });

        const icons = {
          key: '<svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M11.5 1a3.49 3.49 0 0 0-3.3 2.33l-.1.3L1 11.06V15h3.94l1.37-1.37.13-.53-.53-.13L5 13.06V12h1v-1H5v-1h1V9h1v1h1.06l3.11-3.11.3-.1A3.5 3.5 0 1 0 11.5 1zm0 5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>',
          file: '<svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M13.71 4.29l-3-3L10 1H4l-.5.5v13l.5.5h8l.5-.5V5l-.29-.71zM10 5V2.41L12.59 5H10zM4 14V2h5v4h4v8H4z"/></svg>'
        };

        function renderIndexes(data) {
          if (!data || !data.indexes || data.indexes.length === 0) {
            document.getElementById('content').innerHTML = '<p style="padding: 20px;">No indexes found.</p>';
            announceLive('No indexes found.', 'polite');
            return;
          }

          let html = '<table class="tree-table"><caption class="sr-only">Indexes for ' + esc(objName) + '</caption><thead><tr>';
          html += '<th scope="col" style="width: 30%">Name</th><th scope="col" style="width: 40%">Attributes</th><th scope="col">Properties</th>';
          html += '</tr></thead><tbody>';

          data.indexes.forEach(idx => {
            const rowClass = idx.isPrimary ? 'primary-key' : '';
            html += '<tr>';
            html += '<td class="index-name ' + rowClass + '">' + (idx.isPrimary ? icons.key : icons.file) + ' ' + esc(idx.name) + '</td>';

            html += '<td><ul class="attr-list">';
            idx.attributes.forEach(attr => {
              html += '<li class="attr-item"><span>' + esc(attr.name) + '</span> <span class="order-tag">' + (attr.isAscending ? 'ASC' : 'DESC') + '</span></li>';
            });
            html += '</ul></td>';

            html += '<td>';
            if (idx.isPrimary) html += '<span class="nexus-badge prop-tag">Primary</span>';
            if (idx.isUnique) html += '<span class="nexus-badge prop-tag prop-tag-unique">Unique</span>';
            html += '</td>';

            html += '</tr>';
          });

          html += '</tbody></table>';
          document.getElementById('content').innerHTML = html;
          announceLive(data.indexes.length + (data.indexes.length === 1 ? ' index loaded.' : ' indexes loaded.'), 'polite');
        }
      </script>`,
    });
  }
}
