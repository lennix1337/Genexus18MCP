import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxTreeItem } from "../gxTreeProvider";
import { GxUriParser } from "../utils/GxUriParser";
import { escapeHtml } from "../utils/htmlEscape";
import { createNonce, flexShellCss, messagePage } from "../utils/webviewHtml";

// Vendored from npm `mermaid@12.3.0` into resources/mermaid.min.js; the
// webview never fetches a script from a CDN. The devDependency pin supports
// re-vendoring only; runtime uses the vendored file. To update, npm pack the
// pinned version, verify the tarball SRI and dist/mermaid.min.js SHA-256 against
// vendor/mermaid.vendor.json, then copy the bundle and update the manifest.
const MERMAID_ASSET = "mermaid.min.js";

function summarizeMermaidDiagram(
  mermaidSource: string,
  objName?: string,
): { title: string; description: string } {
  const trimmedName = (objName ?? "").trim();
  const title = trimmedName ? `${trimmedName} diagram` : "Mermaid diagram";

  const lines = mermaidSource
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("%%"));

  const firstLine = lines[0] ?? "";
  let kind = "Diagram";
  if (/^(?:graph|flowchart)\b/i.test(firstLine)) kind = "Flowchart diagram";
  else if (/^sequenceDiagram\b/i.test(firstLine)) kind = "Sequence diagram";
  else if (/^classDiagram\b/i.test(firstLine)) kind = "Class diagram";
  else if (/^erDiagram\b/i.test(firstLine)) kind = "Entity-relationship diagram";
  else if (/^stateDiagram\b/i.test(firstLine)) kind = "State diagram";
  else if (/^gantt\b/i.test(firstLine)) kind = "Gantt diagram";
  else if (/^pie\b/i.test(firstLine)) kind = "Pie chart";

  const edgeMatches = mermaidSource.match(/(?:<--|-->|-\.->|==>|--o|--x|---|->)/g) ?? [];
  const edgeCount = edgeMatches.length;
  const edgeText =
    edgeCount > 0
      ? ` with ${edgeCount} ${edgeCount === 1 ? "relationship" : "relationships"}`
      : "";
  const description = `${kind}${edgeText}. Expand the Diagram text summary for the full diagram source.`;

  return { title, description };
}

export class DiagramView {
  private static panels = new Map<string, vscode.WebviewPanel>();

  /**
   * Builds the CSP-hardened HTML for the diagram webview. Exported for testing.
   * The source is HTML-escaped: mermaid reads the <pre> innerHTML and entity-decodes
   * it, so the diagram text round-trips unchanged.
   */
  static buildHtml(
    webview: vscode.Webview,
    extensionUri: vscode.Uri,
    mermaidSource: string,
    objName?: string,
  ): string {
    const mermaidUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "resources", MERMAID_ASSET),
    );
    const scriptNonce = createNonce();
    const { title, description } = summarizeMermaidDiagram(mermaidSource, objName);
    const safeTitleJson = JSON.stringify(title).replace(/</g, "\\u003c");
    const safeDescJson = JSON.stringify(description).replace(/</g, "\\u003c");
    return `
            <!DOCTYPE html>
            <html>
            <head>
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${scriptNonce}' ${webview.cspSource};">
                <style>
                    ${flexShellCss()}
                    body {
                        font-family: var(--vscode-font-family, sans-serif);
                        background-color: var(--vscode-editor-background, #1e1e1e);
                        color: var(--vscode-editor-foreground, #ccc);
                        padding: 12px;
                        gap: 12px;
                    }
                    .diagram-canvas {
                        flex: 1 1 auto;
                        min-height: 0;
                        overflow: auto;
                    }
                    .diagram-summary {
                        flex: 0 0 auto;
                        border: 1px solid var(--vscode-panel-border, #444);
                        border-radius: 4px;
                        padding: 8px 10px;
                        background: var(--vscode-editorWidget-background, #252526);
                    }
                    .diagram-summary summary {
                        cursor: pointer;
                        font-weight: 600;
                    }
                    .diagram-summary p {
                        margin: 8px 0;
                    }
                    .diagram-source-fallback {
                        margin: 8px 0 0;
                        padding: 8px;
                        overflow-x: auto;
                        white-space: pre-wrap;
                        word-break: break-word;
                        background: var(--vscode-textCodeBlock-background, #1e1e1e);
                        border-radius: 3px;
                    }
                </style>
                <script nonce="${scriptNonce}" src="${mermaidUri}"></script>
                <script nonce="${scriptNonce}">
                    mermaid.initialize({ startOnLoad: false, layout: 'dagre', theme: 'default', look: 'classic' });
                    (function () {
                        const diagramTitle = ${safeTitleJson};
                        const diagramDesc = ${safeDescJson};
                        const svgNs = 'http://www.w3.org/2000/svg';

                        function labelDiagramSvg() {
                            const svg = document.querySelector('.mermaid svg');
                            if (!svg) return;
                            svg.setAttribute('role', 'img');

                            let titleEl = svg.querySelector('title#diagram-svg-title');
                            if (!titleEl) {
                                titleEl = document.createElementNS(svgNs, 'title');
                                titleEl.setAttribute('id', 'diagram-svg-title');
                                svg.insertBefore(titleEl, svg.firstChild);
                            }
                            titleEl.textContent = diagramTitle;

                            let descEl = svg.querySelector('desc#diagram-svg-desc');
                            if (!descEl) {
                                descEl = document.createElementNS(svgNs, 'desc');
                                descEl.setAttribute('id', 'diagram-svg-desc');
                                titleEl.insertAdjacentElement('afterend', descEl);
                            }
                            descEl.textContent = diagramDesc;

                            svg.setAttribute('aria-labelledby', 'diagram-svg-title');
                            svg.setAttribute('aria-describedby', 'diagram-svg-desc diagram-text-summary');
                        }

                        function renderDiagram() {
                            if (typeof mermaid.run === 'function') {
                                mermaid.run({ querySelector: '.mermaid' })
                                    .then(labelDiagramSvg)
                                    .catch(function (err) { console.error('Mermaid render failed:', err); });
                            } else if (typeof mermaid.init === 'function') {
                                mermaid.init(undefined, '.mermaid');
                                labelDiagramSvg();
                            }
                        }

                        if (document.readyState === 'loading') {
                            document.addEventListener('DOMContentLoaded', renderDiagram);
                        } else {
                            renderDiagram();
                        }
                    })();
                </script>
            </head>
            <body>
                <div class="diagram-canvas webview-main">
                    <pre class="mermaid">
                        ${escapeHtml(mermaidSource)}
                    </pre>
                </div>
                <details class="diagram-summary" id="diagram-text-summary">
                    <summary>Diagram text summary</summary>
                    <p>${escapeHtml(description)}</p>
                    <pre class="diagram-source-fallback"><code>${escapeHtml(mermaidSource)}</code></pre>
                </details>
            </body>
            </html>
        `;
  }

  static async show(
    item: GxTreeItem | undefined,
    provider: GxFileSystemProvider,
    extensionUri: vscode.Uri,
  ) {
    let objName = "";
    if (item && item.gxName) {
      objName = item.gxName;
    } else {
      const editor = vscode.window.activeTextEditor;
      let targetUri = editor?.document.uri;
      if (!targetUri || !GxUriParser.isGeneXusUri(targetUri)) {
        const visibleGxEditor = vscode.window.visibleTextEditors.find(
          (e) => GxUriParser.isGeneXusUri(e.document.uri)
        );
        if (visibleGxEditor) targetUri = visibleGxEditor.document.uri;
      }
      
      if (targetUri && GxUriParser.isGeneXusUri(targetUri)) {
        objName = GxUriParser.getObjectName(targetUri);
      }
    }

    if (!objName) {
      vscode.window.showErrorMessage("Selecione um objeto para gerar o diagrama.");
      return;
    }

    if (this.panels.has(objName)) {
        this.panels.get(objName)!.reveal(vscode.ViewColumn.Beside);
        return;
    }

    const panel = vscode.window.createWebviewPanel(
      "gxDiagram",
      `${objName} Diagram`,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "resources")],
      }
    );

    this.panels.set(objName, panel);
    panel.onDidDispose(() => this.panels.delete(objName));

    panel.webview.html = messagePage(`Gerando Diagrama para ${objName}...`);

    try {
      const result = await provider.callMcpTool("genexus_doc", {
        action: "visualize",
        target: objName,
      });

      if (result && result.mermaid) {
        panel.webview.html = DiagramView.buildHtml(panel.webview, extensionUri, result.mermaid, objName);
      } else {
        panel.webview.html = messagePage("Não foi possível gerar o diagrama para este objeto.");
      }
    } catch (e) {
      panel.webview.html = messagePage(`Erro: ${e}`);
    }
  }
}
