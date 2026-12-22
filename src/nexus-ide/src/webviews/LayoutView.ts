import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxUriParser } from "../utils/GxUriParser";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { escapeHtml } from "../utils/htmlEscape";
import {
  createNonce,
  flexShellCss,
  isRetryMessage,
  messagePage,
  renderWebviewShell,
  retryableErrorPage,
} from "../utils/webviewHtml";

export class LayoutView {
  private static panels = new Map<string, vscode.WebviewPanel>();

  /**
   * Builds the CSP-hardened OUTER HTML for the layout webview. The SDK-authored
   * `sdkHtml` (the GeneXus Layout part's own full HTML document, unknown shape/origin)
   * is never assigned directly to `panel.webview.html` — it's contained in a `sandbox`ed
   * `<iframe srcdoc>` so it cannot reach `acquireVsCodeApi`, the extension's webview
   * message channel, or any `vscode-resource:` origin. Exported for testing.
   *
   * Sandbox level: `allow-scripts` only (no `allow-same-origin`, no `allow-popups`,
   * no `allow-forms`, no `allow-top-navigation`). This is the MOST permissive level
   * that still isolates the parent per the plan's STOP condition — the SDK layout may
   * rely on inline scripts to render (GeneXus HTML generators commonly emit them), but
   * without `allow-same-origin` the iframe gets a unique opaque origin, so its scripts
   * cannot read/write the parent DOM, call `acquireVsCodeApi`, or access `document.cookie`/
   * storage of the extension's origin. Follow-up: verify against a real KB layout that
   * this level renders correctly (see plan 060 STOP condition) and tighten further
   * (drop `allow-scripts` too) if the layout turns out to be static markup.
   */
  static buildHtml(webview: vscode.Webview, sdkHtml: string, objName?: string): string {
    const iframeNonce = createNonce();
    // srcdoc value must be HTML-attribute-escaped, not just quoted.
    const escapedSrcdoc = sdkHtml
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;");
    const trimmedName = (objName ?? "").trim();
    const iframeTitle = trimmedName
      ? `${trimmedName} layout preview (read-only)`
      : "Layout preview (read-only)";
    return renderWebviewShell({
      lang: "en",
      title: iframeTitle,
      csp: `default-src 'none'; style-src 'nonce-${iframeNonce}'; frame-src 'self'; child-src 'self';`,
      styleNonce: iframeNonce,
      styles: `
        ${flexShellCss()}
        .readonly-banner {
          flex: 0 0 auto;
          font-family: var(--vscode-font-family, sans-serif);
          font-size: 12px;
          padding: 4px 8px;
          background: var(--vscode-editorWidget-background, #2d2d2d);
          color: var(--vscode-descriptionForeground, #ccc);
          border-bottom: 1px solid var(--vscode-widget-border, #454545);
          overflow-wrap: anywhere;
        }
        .layout-main {
          display: flex;
          flex-direction: column;
        }
        iframe { width: 100%; flex: 1 1 auto; min-height: 0; border: none; display: block; }
      `,
      headerHtml: `<header class="readonly-banner"><h1 class="sr-only">${escapeHtml(iframeTitle)}</h1>Read-only preview — edit the layout in the GeneXus IDE.</header>`,
      mainClass: "webview-main layout-main",
      bodyHtml: `<iframe title="${escapeHtml(iframeTitle)}" sandbox="allow-scripts" srcdoc="${escapedSrcdoc}"></iframe>`,
    });
  }

  static async show(uri: vscode.Uri, provider: GxFileSystemProvider) {
    const info = GxUriParser.parse(uri);
    if (!info) return;

    const { name: objName, type: typeStr } = info;
    const uriKey = uri.toString();
    const target = typeStr ? `${typeStr}:${objName}` : objName;

    if (this.panels.has(uriKey)) {
      this.panels.get(uriKey)!.reveal(vscode.ViewColumn.Beside);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "gxLayout",
      `${objName} Layout (read-only)`,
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

    const loadLayout = async () => {
      if (isLoading || disposed) return;
      isLoading = true;
      panel.webview.html = messagePage(`Carregando Layout de ${objName}...`, {
        lang: "pt-BR",
        title: `${objName} - Carregando Layout`,
      });

      try {
        const result = await provider.readMcpResource(
          `genexus://objects/${target}/part/Layout`,
          30000,
        );
        if (disposed) return;

        let sdkHtml: string | undefined;
        if (result && typeof result === "object" && !result.error && typeof result.source === "string") {
          sdkHtml = result.source;
        } else if (typeof result === "string") {
          sdkHtml = result;
        }

        if (sdkHtml) {
          panel.webview.html = LayoutView.buildHtml(panel.webview, sdkHtml, objName);
        } else {
          panel.webview.html = retryableErrorPage({
            title: "Layout Load Error",
            message: formatMcpErrorMessage("Layout Error:", result || "Erro ao carregar Layout"),
            messageLang: result ? undefined : "pt-BR",
            cspSource: panel.webview.cspSource,
          });
        }
      } catch (e) {
        if (!disposed) {
          panel.webview.html = retryableErrorPage({
            title: "Layout Load Error",
            message: formatMcpErrorMessage("Layout Error:", e),
            cspSource: panel.webview.cspSource,
          });
        }
      } finally {
        isLoading = false;
      }
    };

    panel.webview.onDidReceiveMessage(async (message) => {
      if (isRetryMessage(message)) {
        await loadLayout();
      }
    });

    await loadLayout();
  }
}
