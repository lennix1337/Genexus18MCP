import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxTreeItem } from "../gxTreeProvider";
import { GxUriParser } from "../utils/GxUriParser";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { escapeHtml } from "../utils/htmlEscape";
import {
  accessibleButton,
  accessibleControlsCss,
  createNonce,
  flexShellCss,
  isRetryMessage,
  liveRegionMarkup,
  liveRegionScript,
  messagePage,
  retryableErrorPage,
  webviewBaseStyles,
} from "../utils/webviewHtml";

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
                    ${webviewBaseStyles()}
                    ${accessibleControlsCss()}
                    body {
                        padding: 12px;
                        gap: 12px;
                    }
                    pre.mermaid { margin: 0; background-color: var(--nexus-bg); color: var(--nexus-fg); }
                    pre.mermaid svg { max-width: 100%; height: auto; }
                    .diagram-canvas {
                        flex: 1 1 auto;
                        min-height: 0;
                        overflow: auto;
                    }
                    .diagram-render-error {
                        flex: 0 0 auto;
                        display: flex;
                        flex-wrap: wrap;
                        align-items: center;
                        justify-content: space-between;
                        gap: 8px;
                        padding: 10px 12px;
                        border: 1px solid var(--nexus-border);
                        border-left: 3px solid var(--nexus-status-error);
                        border-radius: 4px;
                        background: var(--nexus-surface);
                        color: var(--nexus-fg);
                    }
                    .diagram-render-error[hidden] {
                        display: none;
                    }
                    .diagram-render-error-body {
                        flex: 1 1 240px;
                    }
                    .diagram-render-error-message {
                        margin: 4px 0 0;
                        white-space: pre-wrap;
                        overflow-wrap: anywhere;
                    }
                    .diagram-render-error-actions {
                        display: flex;
                        flex-wrap: wrap;
                        gap: 8px;
                        align-items: center;
                    }
                    .diagram-summary {
                        flex: 0 0 auto;
                        border: 1px solid var(--nexus-border);
                        border-radius: 4px;
                        padding: 8px 10px;
                        background: var(--nexus-surface);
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
                        background: var(--vscode-textCodeBlock-background, var(--nexus-bg));
                        border-radius: 3px;
                    }
                </style>
                <script nonce="${scriptNonce}" src="${mermaidUri}"></script>
            </head>
            <body>
                ${liveRegionMarkup()}
                <div id="diagram-render-error" class="diagram-render-error" role="alert" hidden>
                    <div class="diagram-render-error-body">
                        <strong class="nexus-error">Diagram render failed</strong>
                        <p id="diagram-render-error-message" class="diagram-render-error-message"></p>
                    </div>
                    <div class="diagram-render-error-actions">
                        ${accessibleButton({
                          id: "btn-retry-render",
                          label: "Retry Render",
                          ariaLabel: "Retry rendering diagram",
                          className: "nexus-btn nexus-btn-primary",
                        })}
                    </div>
                </div>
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
                <script nonce="${scriptNonce}">
                  (function () {
                    ${liveRegionScript()}
                    const diagramEl = document.querySelector('pre.mermaid');
                    if (!diagramEl) return;
                    const rawSource = diagramEl.textContent || '';
                    const renderErrorEl = document.getElementById('diagram-render-error');
                    const renderErrorMsgEl = document.getElementById('diagram-render-error-message');
                    const retryRenderBtn = document.getElementById('btn-retry-render');
                    const summaryEl = document.getElementById('diagram-text-summary');

                    function showRenderError(err) {
                      const errText = err && err.message ? String(err.message) : String(err || 'Unknown render error');
                      if (renderErrorMsgEl) {
                        renderErrorMsgEl.textContent = 'Unable to render Mermaid diagram: ' + errText;
                      }
                      if (renderErrorEl) {
                        renderErrorEl.hidden = false;
                      }
                      if (summaryEl) {
                        summaryEl.open = true;
                      }
                      announceLive('Diagram render failed: ' + errText, 'assertive');
                    }

                    function hideRenderError() {
                      if (renderErrorEl) {
                        renderErrorEl.hidden = true;
                      }
                      if (renderErrorMsgEl) {
                        renderErrorMsgEl.textContent = '';
                      }
                    }

                    function readCssVar(styles, names) {
                      for (let i = 0; i < names.length; i++) {
                        const value = styles.getPropertyValue(names[i]).trim();
                        if (value) return value;
                      }
                      return '';
                    }

                    function getThemeSignature() {
                      const cl = document.body.classList;
                      if (cl.contains('vscode-high-contrast-light')) return 'hc-light';
                      if (cl.contains('vscode-high-contrast')) return 'hc-dark';
                      if (cl.contains('vscode-dark')) return 'dark';
                      return 'light';
                    }

                    function buildMermaidConfig(sig) {
                      const styles = getComputedStyle(document.body);
                      const bg = readCssVar(styles, ['--vscode-editor-background']);
                      const fg = readCssVar(styles, ['--vscode-editor-foreground']);
                      const surface = readCssVar(styles, ['--vscode-editorWidget-background', '--vscode-sideBar-background', '--vscode-editor-background']);
                      const contrastBorder = readCssVar(styles, ['--vscode-contrastBorder', '--vscode-focusBorder', '--vscode-editor-foreground']);
                      const activeBorder = readCssVar(styles, ['--vscode-contrastActiveBorder', '--vscode-focusBorder', '--vscode-editor-foreground']);
                      const border = (sig === 'hc-dark' || sig === 'hc-light')
                        ? contrastBorder
                        : readCssVar(styles, ['--vscode-focusBorder', '--vscode-editor-foreground']);
                      const line = (sig === 'hc-dark' || sig === 'hc-light') ? activeBorder : fg;

                      const themeVariables = {};
                      if (bg) {
                        themeVariables.background = bg;
                        themeVariables.edgeLabelBackground = bg;
                      }
                      if (surface) {
                        themeVariables.mainBkg = surface;
                        themeVariables.primaryColor = surface;
                        themeVariables.secondaryColor = surface;
                        themeVariables.tertiaryColor = surface;
                        themeVariables.clusterBkg = surface;
                        themeVariables.actorBkg = surface;
                      }
                      if (fg) {
                        themeVariables.textColor = fg;
                        themeVariables.primaryTextColor = fg;
                        themeVariables.secondaryTextColor = fg;
                        themeVariables.tertiaryTextColor = fg;
                        themeVariables.actorTextColor = fg;
                        themeVariables.signalTextColor = fg;
                        themeVariables.nodeTextColor = fg;
                      }
                      if (border) {
                        themeVariables.primaryBorderColor = border;
                        themeVariables.secondaryBorderColor = border;
                        themeVariables.tertiaryBorderColor = border;
                        themeVariables.nodeBorder = border;
                        themeVariables.clusterBorder = border;
                        themeVariables.actorBorder = border;
                      }
                      if (line) {
                        themeVariables.lineColor = line;
                        themeVariables.signalColor = line;
                        themeVariables.arrowheadColor = line;
                      }

                      const isHighContrast = sig === 'hc-dark' || sig === 'hc-light';
                      const theme = isHighContrast ? 'base' : (sig === 'dark' ? 'dark' : 'default');
                      return {
                        startOnLoad: false,
                        layout: 'dagre',
                        look: 'classic',
                        theme: theme,
                        themeVariables: themeVariables,
                      };
                    }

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

                    let currentSig = '';
                    let rendering = false;
                    let pending = false;

                    async function renderDiagram(force) {
                      const sig = getThemeSignature();
                      if (!force && sig === currentSig) return;
                      if (rendering) {
                        pending = true;
                        return;
                      }
                      rendering = true;
                      currentSig = sig;
                      try {
                        hideRenderError();
                        diagramEl.removeAttribute('data-processed');
                        diagramEl.textContent = rawSource;
                        mermaid.initialize(buildMermaidConfig(sig));
                        await mermaid.run({ nodes: [diagramEl] });
                        labelDiagramSvg();
                      } catch (err) {
                        showRenderError(err);
                      } finally {
                        rendering = false;
                        if (pending) {
                          pending = false;
                          renderDiagram(false);
                        }
                      }
                    }

                    if (retryRenderBtn) {
                      retryRenderBtn.addEventListener('click', function () {
                        renderDiagram(true);
                      });
                    }

                    renderDiagram(true);

                    const observer = new MutationObserver(function () {
                      renderDiagram(false);
                    });
                    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
                  })();
                </script>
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
    let disposed = false;
    let isLoading = false;

    panel.onDidDispose(() => {
      disposed = true;
      this.panels.delete(objName);
    });

    const loadDiagram = async () => {
      if (isLoading || disposed) return;
      isLoading = true;
      panel.webview.html = messagePage(`Gerando Diagrama para ${objName}...`);

      try {
        const result = await provider.callMcpTool("genexus_doc", {
          action: "visualize",
          target: objName,
        });
        if (disposed) return;

        if (result && result.mermaid) {
          panel.webview.html = DiagramView.buildHtml(panel.webview, extensionUri, result.mermaid, objName);
        } else {
          panel.webview.html = retryableErrorPage({
            title: "Diagram Load Error",
            message: formatMcpErrorMessage(
              "Diagram Error:",
              result || "Não foi possível gerar o diagrama para este objeto.",
            ),
            cspSource: panel.webview.cspSource,
          });
        }
      } catch (e) {
        if (!disposed) {
          panel.webview.html = retryableErrorPage({
            title: "Diagram Load Error",
            message: formatMcpErrorMessage("Diagram Error:", e),
            cspSource: panel.webview.cspSource,
          });
        }
      } finally {
        isLoading = false;
      }
    };

    panel.webview.onDidReceiveMessage(async (message) => {
      if (isRetryMessage(message)) {
        await loadDiagram();
      }
    });

    await loadDiagram();
  }
}
