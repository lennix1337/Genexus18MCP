import * as assert from "assert";
import * as vscode from "vscode";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxTreeItem } from "../../gxTreeProvider";
import { DiagramView } from "../../webviews/DiagramView";
import { HistoryView } from "../../webviews/HistoryView";
import { IndexView } from "../../webviews/IndexView";
import { LayoutView } from "../../webviews/LayoutView";
import { PropertiesView } from "../../webviews/PropertiesView";
import { StructureView } from "../../webviews/StructureView";
import { isRetryMessage, retryableErrorPage } from "../../utils/webviewHtml";

const CSP_SOURCE = "vscode-webview://test";
const NONCE = "RETRYTESTNONCE==";
const XSS_PAYLOAD = `</script><img src=x onerror=alert(1)><b>`;

interface MockPanelHandle {
  panel: vscode.WebviewPanel;
  postedMessages: unknown[];
  htmlHistory: string[];
  emitMessage: (message: unknown) => Promise<void>;
  dispose: () => void;
}

function createMockWebviewPanel(): MockPanelHandle {
  let html = "";
  const htmlHistory: string[] = [];
  const postedMessages: unknown[] = [];
  const messageListeners = new Set<(message: unknown) => unknown>();
  const disposeListeners = new Set<() => void>();

  const webview: any = {
    cspSource: CSP_SOURCE,
    get html() {
      return html;
    },
    set html(value: string) {
      html = value;
      htmlHistory.push(value);
    },
    asWebviewUri(uri: vscode.Uri) {
      return uri;
    },
    async postMessage(message: unknown) {
      postedMessages.push(message);
      return true;
    },
    onDidReceiveMessage(listener: (message: unknown) => unknown) {
      messageListeners.add(listener);
      return {
        dispose() {
          messageListeners.delete(listener);
        },
      };
    },
  };

  const panel: any = {
    webview,
    reveal() {
      // no-op
    },
    onDidDispose(listener: () => void) {
      disposeListeners.add(listener);
      return {
        dispose() {
          disposeListeners.delete(listener);
        },
      };
    },
    dispose() {
      for (const listener of Array.from(disposeListeners)) {
        listener();
      }
      disposeListeners.clear();
      messageListeners.clear();
    },
  };

  return {
    panel: panel as vscode.WebviewPanel,
    postedMessages,
    htmlHistory,
    async emitMessage(message: unknown) {
      const promises: unknown[] = [];
      for (const listener of Array.from(messageListeners)) {
        promises.push(listener(message));
      }
      await Promise.all(promises);
    },
    dispose() {
      panel.dispose();
    },
  };
}

async function withMockWebviewPanel<T>(fn: (handle: MockPanelHandle) => Promise<T>): Promise<T> {
  const handle = createMockWebviewPanel();
  const originalCreate = vscode.window.createWebviewPanel;
  (vscode.window as any).createWebviewPanel = () => handle.panel;
  try {
    return await fn(handle);
  } finally {
    handle.dispose();
    (vscode.window as any).createWebviewPanel = originalCreate;
  }
}

function directive(html: string, name: string): string {
  const csp = /Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1] ?? "";
  return csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

suite("Webviews - shared retryable error states and MCP formatting", function () {
  this.timeout(10000);

  test("retryableErrorPage enforces strict nonce CSP, escaping, accessibility, and live regions", () => {
    const html = retryableErrorPage({
      title: `Load failed ${XSS_PAYLOAD}`,
      message: `Gateway error ${XSS_PAYLOAD}`,
      retryLabel: `Retry ${XSS_PAYLOAD}`,
      retryAriaLabel: `Retry loading ${XSS_PAYLOAD}`,
      cspSource: CSP_SOURCE,
      nonce: NONCE,
    });

    assert.strictEqual(directive(html, "script-src"), `script-src 'nonce-${NONCE}'`);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(html), "script-src must not allow unsafe-inline");
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), "must not emit inline event handlers");
    assert.ok(!html.includes("<img src=x"), "XSS markup must be escaped");
    assert.strictEqual((html.match(/<\/script>/g) ?? []).length, 1, "message must not close script tag");

    assert.ok(html.includes('id="btn-retry"'), "expected accessible retry button with id btn-retry");
    assert.ok(html.includes('type="button"'), "expected native button type=button");
    assert.ok(html.includes('role="alert"'), "expected alert role");
    assert.ok(html.includes('role="status"') && html.includes('aria-live="polite"'), "expected polite live region");
    assert.ok(html.includes('aria-live="assertive"'), "expected assertive live region");
    assert.ok(html.includes("announceLive("), "expected live region announcement");
    assert.ok(/min-height:\s*24px/.test(html), "expected WCAG 24px minimum button target height");
    assert.ok(html.includes("--vscode-editor-background"), "expected VS Code theme tokens");
    assert.ok(html.includes("body.vscode-high-contrast"), "expected high-contrast overrides");

    const styleBlocks = html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? [];
    assert.ok(styleBlocks.length > 0, "expected <style> block");
    for (const block of styleBlocks) {
      assert.ok(!/#[0-9a-f]{3,8}\b/i.test(block), "retryableErrorPage must not contain hardcoded hex colors");
      assert.ok(!/opacity\s*:\s*0?\.[0-9]+/i.test(block), "retryableErrorPage must not use low opacity");
    }
  });

  test("retryableErrorPage supports messageLang, retryingLabel, escaping, and Label in Name defaults", () => {
    const defaultHtml = retryableErrorPage({
      message: "Something failed",
      cspSource: CSP_SOURCE,
      nonce: NONCE,
    });
    assert.ok(defaultHtml.includes('<html lang="en">'), "default document lang should be en");
    assert.ok(
      defaultHtml.includes('<p id="error-message" class="error-message">Something failed</p>'),
      "default #error-message should not emit redundant lang attribute",
    );
    assert.ok(
      defaultHtml.includes('id="btn-retry" class="nexus-btn nexus-btn-primary retry-btn" aria-label="Retry loading">Retry</button>'),
      "default retry button should use Retry label and Retry loading aria-label",
    );
    assert.ok(defaultHtml.includes('const retryingText = "Retrying...";'), "default retryingText should be Retrying...");

    const customLabelHtml = retryableErrorPage({
      lang: "pt-BR",
      messageLang: "pt-br",
      title: "Erro",
      message: "Falha",
      retryLabel: "Tentar novamente",
      retryingLabel: "Tentando novamente...",
      cspSource: CSP_SOURCE,
      nonce: NONCE,
    });
    assert.ok(customLabelHtml.includes('<html lang="pt-BR">'), "expected pt-BR document lang");
    assert.ok(
      customLabelHtml.includes('<p id="error-message" class="error-message">Falha</p>'),
      "messageLang matching document lang case-insensitively must not emit redundant lang attribute",
    );
    assert.ok(
      customLabelHtml.includes('id="btn-retry" class="nexus-btn nexus-btn-primary retry-btn">Tentar novamente</button>'),
      "custom retryLabel without retryAriaLabel must omit aria-label to preserve Label in Name",
    );
    assert.ok(
      customLabelHtml.includes('const retryingText = "Tentando novamente...";'),
      "expected custom retryingLabel in click handler",
    );

    const mixedLangHtml = retryableErrorPage({
      lang: `en${XSS_PAYLOAD}`,
      messageLang: `pt-BR${XSS_PAYLOAD}`,
      message: "Erro ao carregar",
      retryingLabel: `Retrying ${XSS_PAYLOAD}`,
      cspSource: CSP_SOURCE,
      nonce: NONCE,
    });
    assert.ok(!mixedLangHtml.includes("<img src=x"), "lang, messageLang, and retryingLabel must escape XSS payloads");
    assert.strictEqual((mixedLangHtml.match(/<\/script>/g) ?? []).length, 1, "retryingLabel must not close script tag");
    assert.ok(
      /<p id="error-message" class="error-message" lang="pt-BR&lt;\/script&gt;/.test(mixedLangHtml),
      "expected escaped messageLang attribute on #error-message",
    );
  });

  test("isRetryMessage accepts only { command: 'retry' }", () => {
    assert.strictEqual(isRetryMessage({ command: "retry" }), true);
    assert.strictEqual(isRetryMessage({ command: "save" }), false);
    assert.strictEqual(isRetryMessage({ command: 123 }), false);
    assert.strictEqual(isRetryMessage({}), false);
    assert.strictEqual(isRetryMessage("retry"), false);
    assert.strictEqual(isRetryMessage(null), false);
    assert.strictEqual(isRetryMessage(undefined), false);
  });

  test("StructureView formats load/save MCP errors, retries in place, prevents overlapping retries, and shows inline save banner", async () => {
    const html = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assert.ok(html.includes('id="save-error-banner"'), "expected inline save error banner");
    assert.ok(html.includes('id="btn-retry-save"'), "expected Retry Save button");
    assert.ok(html.includes('id="btn-dismiss-error"'), "expected Dismiss button");
    assert.ok(html.includes("showSaveError("), "expected client handler to render save error inline");
    assert.ok(!html.includes("console.error('Error:', data.message)"), "must not hide save error in console.error only");

    await withMockWebviewPanel(async (handle) => {
      const uri = vscode.Uri.parse("gxkb18:/Transaction/Customer.trn.gx");
      let getCalls = 0;
      const retryDeferred = createDeferred<any>();
      const provider = {
        callMcpTool: async (_tool: string, args: any) => {
          if (args.action === "get_visual") {
            getCalls++;
            if (getCalls === 1) {
              throw new Error(JSON.stringify({
                code: "outcome_unknown",
                error: "Gateway timed out",
                target: "Transaction:Customer",
              }));
            }
            return retryDeferred.promise;
          }
          if (args.action === "update_visual") {
            return {
              code: "outcome_unknown",
              error: "Save rejected by KB",
              target: "Transaction:Customer",
              details: "Attribute length invalid",
            };
          }
          return undefined;
        },
      } as unknown as GxFileSystemProvider;

      await StructureView.show(uri, provider);
      assert.strictEqual(getCalls, 1);
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retryable error page on load failure");
      assert.ok(
        handle.panel.webview.html.includes("Structure Error: | Gateway timed out | Object: Transaction:Customer | Inspect the operation before retrying"),
        "expected formatted MCP error message on load failure",
      );

      // Fire two overlapping retry messages while the second load is in flight.
      const retry1 = handle.emitMessage({ command: "retry" });
      const retry2 = handle.emitMessage({ command: "retry" });
      assert.strictEqual(getCalls, 2, "duplicate retry message during in-flight load must be ignored");

      // Envelope of a real Transaction get_visual response.
      retryDeferred.resolve({
        status: "ok",
        code: "StructureRead",
        target: "Transaction:Customer",
        result: {
          name: "Customer",
          type: "Transaction",
          children: [{ name: "CustomerId", isKey: true, isLevel: false, type: "NUMERIC(4)", nullable: "No" }],
        },
      });
      await Promise.all([retry1, retry2]);

      assert.ok(handle.panel.webview.html.includes('id="save-error-banner"'), "expected structure view after retry");
      assert.ok(
        handle.postedMessages.some((m: any) => m.type === "update"),
        "expected update message after retry succeeds",
      );
      const loaded = handle.postedMessages.find((m: any) => m.type === "update") as any;
      assert.strictEqual(loaded.structure.children[0].name, "CustomerId");

      // Trigger save failure and verify formatted MCP error is posted to the webview.
      await handle.emitMessage({ command: "save", structure: { children: [{ name: "CustomerId" }] } });
      const saveErr = handle.postedMessages.find((m: any) => m.type === "error") as any;
      assert.ok(saveErr, "expected error message posted on save failure");
      assert.ok(
        saveErr.message.includes("Save failed: | Save rejected by KB | Object: Transaction:Customer | Attribute length invalid | Inspect the operation before retrying"),
        `unexpected save error message: ${saveErr.message}`,
      );
    });
  });

  test("IndexView formats MCP errors, retries in place, and ignores overlapping retries", async () => {
    await withMockWebviewPanel(async (handle) => {
      const uri = vscode.Uri.parse("gxkb18:/Table/Customer.tab.gx");
      let calls = 0;
      const retryDeferred = createDeferred<any>();
      const provider = {
        callMcpTool: async () => {
          calls++;
          if (calls === 1) {
            return { error: "Index service unavailable", target: "Table:Customer" };
          }
          return retryDeferred.promise;
        },
      } as unknown as GxFileSystemProvider;

      await IndexView.show(uri, provider);
      assert.strictEqual(calls, 1);
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retry button on IndexView failure");
      assert.ok(
        handle.panel.webview.html.includes("Indexes Error: | Index service unavailable | Object: Table:Customer"),
        "expected formatted MCP error in IndexView",
      );

      const retry1 = handle.emitMessage({ command: "retry" });
      const retry2 = handle.emitMessage({ command: "retry" });
      assert.strictEqual(calls, 2, "overlapping retry in IndexView must be ignored");

      // Envelope of a real get_indexes response.
      retryDeferred.resolve({
        status: "ok",
        code: "IndexesRead",
        target: "Table:Customer",
        result: { name: "Customer", indexes: [{ name: "ICustomer", isPrimary: true, isUnique: true, attributes: [] }] },
      });
      await Promise.all([retry1, retry2]);

      assert.ok(
        handle.postedMessages.some((m: any) => m.type === "update"),
        "expected update message after IndexView retry",
      );
    });
  });

  test("DiagramView formats MCP load errors, retries in place, and handles mermaid.run() failures with summary fallback", async () => {
    const extensionUri = vscode.Uri.joinPath(vscode.Uri.file(__dirname), "..", "..", "..");

    await withMockWebviewPanel(async (handle) => {
      const buildHtml = DiagramView.buildHtml(handle.panel.webview, extensionUri, "graph TD; A-->B;", "Customer");
      assert.ok(buildHtml.includes('id="diagram-render-error"'), "expected inline render error banner in DiagramView");
      assert.ok(buildHtml.includes('id="btn-retry-render"'), "expected Retry Render button in DiagramView");
      assert.ok(
        buildHtml.includes('id="btn-retry-render" class="nexus-btn nexus-btn-primary" aria-label="Retry Render for diagram">Retry Render</button>'),
        "expected #btn-retry-render accessible name to start with visible Retry Render label",
      );
      assert.ok(/catch\s*\(err\)\s*\{\s*showRenderError\(err\);/.test(buildHtml), "expected catch block around mermaid.run()");
      assert.ok(buildHtml.includes("summaryEl.open = true"), "expected render error to auto-expand #diagram-text-summary");
      assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(buildHtml), "DiagramView must not emit inline event handlers");

      let calls = 0;
      const retryDeferred = createDeferred<any>();
      const provider = {
        callMcpTool: async () => {
          calls++;
          if (calls === 1) {
            throw new Error(JSON.stringify({ error: "Diagram timeout", target: "Customer" }));
          }
          return retryDeferred.promise;
        },
      } as unknown as GxFileSystemProvider;

      const item = { gxName: "Customer" } as GxTreeItem;
      await DiagramView.show(item, provider, extensionUri);
      assert.strictEqual(calls, 1);
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retry button on DiagramView load failure");
      assert.ok(
        handle.panel.webview.html.includes("Diagram Error: | Diagram timeout | Object: Customer"),
        "expected formatted MCP error on DiagramView load failure",
      );

      const retry1 = handle.emitMessage({ command: "retry" });
      const retry2 = handle.emitMessage({ command: "retry" });
      assert.strictEqual(calls, 2, "overlapping retry in DiagramView must be ignored");

      retryDeferred.resolve({ mermaid: "graph TD; A-->B;" });
      await Promise.all([retry1, retry2]);

      assert.ok(handle.panel.webview.html.includes('id="diagram-text-summary"'), "expected DiagramView HTML after retry");
    });
  });

  test("LayoutView escapes loading/error HTML, formats MCP errors, retries in place, and keeps sandboxed iframe", async () => {
    await withMockWebviewPanel(async (handle) => {
      const uri = vscode.Uri.parse("gxkb18:/WebPanel/Home.wp.gx");
      let calls = 0;
      const retryDeferred = createDeferred<any>();
      const provider = {
        readMcpResource: async () => {
          calls++;
          if (calls === 1) {
            throw new Error(JSON.stringify({ error: `Bad <script> layout`, part: "Layout" }));
          }
          return retryDeferred.promise;
        },
      } as unknown as GxFileSystemProvider;

      await LayoutView.show(uri, provider);
      assert.strictEqual(calls, 1);
      assert.ok(
        handle.htmlHistory[0].includes("Content-Security-Policy"),
        "LayoutView loading page must use shared CSP-hardened messagePage",
      );
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retry button on LayoutView failure");
      assert.ok(
        handle.panel.webview.html.includes("Layout Error: | Bad &lt;script&gt; layout | Part: Layout"),
        "expected escaped formatted MCP error in LayoutView",
      );

      const retry1 = handle.emitMessage({ command: "retry" });
      const retry2 = handle.emitMessage({ command: "retry" });
      assert.strictEqual(calls, 2, "overlapping retry in LayoutView must be ignored");

      retryDeferred.resolve({ source: "<html><body><h1>Layout OK</h1></body></html>" });
      await Promise.all([retry1, retry2]);

      assert.ok(
        /<iframe[^>]*\bsandbox="allow-scripts"[^>]*srcdoc="/.test(handle.panel.webview.html),
        "LayoutView must retain sandboxed iframe on successful retry",
      );
      assert.ok(!handle.panel.webview.html.includes("allow-same-origin"), "LayoutView must not grant allow-same-origin");
    });
  });

  test("PropertiesView renders retryable error page on load failure and reloads in place on retry", async () => {
    await withMockWebviewPanel(async (handle) => {
      let calls = 0;
      const retryDeferred = createDeferred<any>();
      const provider = {
        callMcpTool: async () => {
          calls++;
          if (calls === 1) {
            return { error: "Properties backend busy", target: "Transaction:Customer" };
          }
          return retryDeferred.promise;
        },
      } as unknown as GxFileSystemProvider;

      await PropertiesView.show("Transaction:Customer", null, provider);
      assert.strictEqual(calls, 1);
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retry button on PropertiesView failure");
      assert.ok(
        handle.panel.webview.html.includes("Properties Error: | Properties backend busy | Object: Transaction:Customer"),
        "expected formatted MCP error in PropertiesView",
      );

      const retry1 = handle.emitMessage({ command: "retry" });
      const retry2 = handle.emitMessage({ command: "retry" });
      assert.strictEqual(calls, 2, "overlapping retry in PropertiesView must be ignored");

      retryDeferred.resolve({ properties: [{ name: "Description", value: "Customer" }] });
      await Promise.all([retry1, retry2]);

      assert.ok(
        handle.postedMessages.some((m: any) => m.type === "update"),
        "expected update message after PropertiesView retry",
      );
    });
  });

  test("HistoryView renders retryable error page on load failure and reloads in place on retry", async () => {
    await withMockWebviewPanel(async (handle) => {
      const uri = vscode.Uri.parse("gxkb18:/Procedure/MyProc.prc.gx");
      let calls = 0;
      const retryDeferred = createDeferred<any>();
      const provider = {
        callMcpTool: async () => {
          calls++;
          if (calls === 1) {
            return { error: "History unavailable", target: "MyProc" };
          }
          return retryDeferred.promise;
        },
      } as unknown as GxFileSystemProvider;
      const historyProvider = { clear() {}, update() {} };

      await HistoryView.show(uri, provider, historyProvider);
      assert.strictEqual(calls, 1);
      assert.ok(handle.htmlHistory[0].includes('<html lang="en">'), "expected HistoryView loading page to declare lang=en");
      assert.ok(handle.htmlHistory[0].includes("Loading history for MyProc..."), "expected English loading copy in HistoryView");
      assert.ok(handle.panel.webview.html.includes('<html lang="en">'), "expected HistoryView error page to declare lang=en");
      assert.ok(handle.panel.webview.html.includes("History Load Error"), "expected English error heading in HistoryView");
      assert.ok(
        handle.panel.webview.html.includes('id="btn-retry" class="nexus-btn nexus-btn-primary retry-btn" aria-label="Retry loading">Retry</button>'),
        "expected English retry button with matching accessible name in HistoryView",
      );
      assert.ok(
        handle.panel.webview.html.includes('const retryingText = "Retrying...";'),
        "expected English retrying status text in HistoryView",
      );
      assert.ok(
        handle.panel.webview.html.includes("History Error: | History unavailable | Object: MyProc"),
        "expected formatted MCP error in HistoryView",
      );

      const retry1 = handle.emitMessage({ command: "retry" });
      const retry2 = handle.emitMessage({ command: "retry" });
      assert.strictEqual(calls, 2, "overlapping retry in HistoryView must be ignored");

      retryDeferred.resolve({
        history: [
          { version: 1, date: "2026-12-20", user: "dev", comment: "" },
          { version: 2, date: "2026-12-21", user: "dev", comment: "Init" },
        ],
      });
      await Promise.all([retry1, retry2]);

      assert.ok(handle.panel.webview.html.includes('<html lang="en">'), "expected HistoryView table shell to declare lang=en");
      assert.ok(handle.panel.webview.html.includes("Revision History: MyProc"), "expected English HistoryView heading after retry");
      assert.ok(handle.panel.webview.html.includes("Native SDK"), "expected English Native SDK badge in HistoryView");
      assert.ok(handle.panel.webview.html.includes("Date / Time"), "expected English Date / Time header in HistoryView");
      assert.ok(handle.panel.webview.html.includes("Author"), "expected English Author header in HistoryView");
      assert.ok(handle.panel.webview.html.includes("Commit Comment"), "expected English Commit Comment header in HistoryView");
      assert.ok(handle.panel.webview.html.includes("Actions"), "expected English Actions header in HistoryView");
      assert.ok(handle.panel.webview.html.includes("No comment"), "expected English No comment fallback in HistoryView");
      assert.ok(handle.panel.webview.html.includes(">Compare (Diff)</button>"), "expected English Compare (Diff) button in HistoryView");
      assert.ok(!handle.panel.webview.html.includes('lang="pt-BR"'), "HistoryView must not emit lang=pt-BR");

      const emptyHtml = HistoryView.getHtml("MyProc", "", CSP_SOURCE, NONCE);
      assert.ok(emptyHtml.includes("No revisions found."), "expected English empty state in HistoryView");
    });
  });

  test("DiagramView and LayoutView render English loading pages and single-language English fallback errors", async () => {
    const extensionUri = vscode.Uri.joinPath(vscode.Uri.file(__dirname), "..", "..", "..");

    await withMockWebviewPanel(async (handle) => {
      const provider = {
        callMcpTool: async () => null,
      } as unknown as GxFileSystemProvider;

      await DiagramView.show({ gxName: "Customer" } as GxTreeItem, provider, extensionUri);
      assert.ok(handle.htmlHistory[0].includes('<html lang="en">'), "expected English loading page in DiagramView");
      assert.ok(handle.htmlHistory[0].includes("Generating diagram for Customer..."), "expected English loading copy in DiagramView");
      assert.ok(handle.panel.webview.html.includes('<html lang="en">'), "expected English error card shell in DiagramView");
      assert.ok(
        handle.panel.webview.html.includes(
          '<p id="error-message" class="error-message">Diagram Error: | Unable to generate the diagram for this object.</p>',
        ),
        "expected single-language English fallback error message in DiagramView without lang=pt-BR",
      );
      assert.ok(!handle.panel.webview.html.includes('lang="pt-BR"'), "DiagramView must not emit lang=pt-BR");
    });

    await withMockWebviewPanel(async (handle) => {
      const uri = vscode.Uri.parse("gxkb18:/WebPanel/Home.wp.gx");
      const provider = {
        readMcpResource: async () => null,
      } as unknown as GxFileSystemProvider;

      await LayoutView.show(uri, provider);
      assert.ok(handle.htmlHistory[0].includes('<html lang="en">'), "expected English loading page in LayoutView");
      assert.ok(handle.htmlHistory[0].includes("Loading layout for Home..."), "expected English loading copy in LayoutView");
      assert.ok(handle.panel.webview.html.includes('<html lang="en">'), "expected English error card shell in LayoutView");
      assert.ok(
        handle.panel.webview.html.includes(
          '<p id="error-message" class="error-message">Layout Error: | Unable to load layout.</p>',
        ),
        "expected single-language English fallback error message in LayoutView without lang=pt-BR",
      );
      assert.ok(!handle.panel.webview.html.includes('lang="pt-BR"'), "LayoutView must not emit lang=pt-BR");
    });
  });

  test("HistoryView and DiagramView show English missing-selection error toasts", async () => {
    const extensionUri = vscode.Uri.joinPath(vscode.Uri.file(__dirname), "..", "..", "..");
    const messages: string[] = [];
    const originalShowError = vscode.window.showErrorMessage;
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      messages.push(msg);
      return undefined;
    };
    try {
      const provider = {} as unknown as GxFileSystemProvider;
      await HistoryView.show(undefined, provider, { clear() {}, update() {} });
      await DiagramView.show(undefined, provider, extensionUri);
      assert.strictEqual(messages[0], "Open or select an object to view its history.");
      assert.strictEqual(messages[1], "Select an object to generate the diagram.");
    } finally {
      (vscode.window as any).showErrorMessage = originalShowError;
    }
  });
});
