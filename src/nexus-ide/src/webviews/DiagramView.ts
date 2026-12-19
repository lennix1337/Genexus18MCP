import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxTreeItem } from "../gxTreeProvider";
import { GxUriParser } from "../utils/GxUriParser";
import { escapeHtml } from "../utils/htmlEscape";
import { createNonce, messagePage, webviewBaseStyles } from "../utils/webviewHtml";

// Vendored from npm `mermaid@12.3.0` into resources/mermaid.min.js; the
// webview never fetches a script from a CDN. The devDependency pin supports
// re-vendoring only; runtime uses the vendored file. To update, npm pack the
// pinned version, verify the tarball SRI and dist/mermaid.min.js SHA-256 against
// vendor/mermaid.vendor.json, then copy the bundle and update the manifest.
const MERMAID_ASSET = "mermaid.min.js";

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
  ): string {
    const mermaidUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "resources", MERMAID_ASSET),
    );
    const scriptNonce = createNonce();
    return `
            <!DOCTYPE html>
            <html>
            <head>
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${scriptNonce}' ${webview.cspSource};">
                <style>
                  ${webviewBaseStyles()}
                  body { padding: 16px; }
                  pre.mermaid { margin: 0; background-color: var(--nexus-bg); color: var(--nexus-fg); }
                  pre.mermaid svg { max-width: 100%; height: auto; }
                </style>
                <script nonce="${scriptNonce}" src="${mermaidUri}"></script>
            </head>
            <body>
                <pre class="mermaid">
                    ${escapeHtml(mermaidSource)}
                </pre>
                <script nonce="${scriptNonce}">
                  (function () {
                    const diagramEl = document.querySelector('pre.mermaid');
                    if (!diagramEl) return;
                    const rawSource = diagramEl.textContent || '';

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
                        diagramEl.removeAttribute('data-processed');
                        diagramEl.textContent = rawSource;
                        mermaid.initialize(buildMermaidConfig(sig));
                        await mermaid.run({ nodes: [diagramEl] });
                      } finally {
                        rendering = false;
                        if (pending) {
                          pending = false;
                          renderDiagram(false);
                        }
                      }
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
    panel.onDidDispose(() => this.panels.delete(objName));

    panel.webview.html = messagePage(`Gerando Diagrama para ${objName}...`);

    try {
      const result = await provider.callMcpTool("genexus_doc", {
        action: "visualize",
        target: objName,
      });

      if (result && result.mermaid) {
        panel.webview.html = DiagramView.buildHtml(panel.webview, extensionUri, result.mermaid);
      } else {
        panel.webview.html = messagePage("Não foi possível gerar o diagrama para este objeto.");
      }
    } catch (e) {
      panel.webview.html = messagePage(`Erro: ${e}`);
    }
  }
}
