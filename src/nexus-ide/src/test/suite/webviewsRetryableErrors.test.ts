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
import { unwrapMcpResponsePayload } from "../../utils/McpResponseEnvelope";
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

  test("unwrapMcpResponsePayload unwraps canonical envelopes, preserves legacy bare payloads, and rejects errors or truncated responses", () => {
    assert.deepStrictEqual(
      unwrapMcpResponsePayload({ status: "ok", code: "GraphGenerated", result: { mermaid: "graph TD; A-->B;" } }),
      { mermaid: "graph TD; A-->B;" },
    );
    assert.deepStrictEqual(
      unwrapMcpResponsePayload({ status: "Success", result: { history: [] } }),
      { history: [] },
    );
    assert.deepStrictEqual(
      unwrapMcpResponsePayload({ properties: [{ name: "Name", value: "Customer" }] }),
      { properties: [{ name: "Name", value: "Customer" }] },
    );

    assert.strictEqual(
      unwrapMcpResponsePayload({ status: "error", error: { code: "NotFound", message: "Object not found" } }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ status: "ok", isError: true, result: { mermaid: "graph TD;" } }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ status: "ok", isTruncated: true, result: { mermaid: "graph TD;" } }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ status: "ok", result: { mermaid: "graph TD;", isTruncated: true } }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ status: "ok", result: null }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ status: "ok", result: ["not-an-object"] }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ status: "partial", result: { history: [] } }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ error: "Legacy failure", target: "Customer" }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ isError: true, mermaid: "graph TD;" }),
      undefined,
    );
    assert.strictEqual(
      unwrapMcpResponsePayload({ isTruncated: true, properties: [] }),
      undefined,
    );
    assert.strictEqual(unwrapMcpResponsePayload(null), undefined);
    assert.strictEqual(unwrapMcpResponsePayload("raw text"), undefined);
    assert.strictEqual(unwrapMcpResponsePayload([]), undefined);
  });

  test("DiagramView unwraps canonical envelopes, supports legacy payloads, and formats canonical error envelopes", async () => {
    const extensionUri = vscode.Uri.joinPath(vscode.Uri.file(__dirname), "..", "..", "..");

    // Canonical McpResponse.Ok envelope
    await withMockWebviewPanel(async (handle) => {
      const provider = {
        callMcpTool: async () => ({
          status: "ok",
          code: "GraphGenerated",
          result: {
            mermaid: "graph TD;\n  Customer[\"Customer\"]\n  Customer --> Invoice",
            nodes: 2,
            edges: 1,
          },
        }),
      } as unknown as GxFileSystemProvider;

      await DiagramView.show({ gxName: "Customer" } as GxTreeItem, provider, extensionUri);
      assert.ok(handle.panel.webview.html.includes('id="diagram-text-summary"'), "expected DiagramView to render canonical mermaid payload");
      assert.ok(handle.panel.webview.html.includes("Customer --&gt; Invoice") || handle.panel.webview.html.includes("Customer --> Invoice"), "expected mermaid content in rendered DiagramView");
    });

    // Canonical error envelope
    await withMockWebviewPanel(async (handle) => {
      const provider = {
        callMcpTool: async () => ({
          status: "error",
          target: "Customer",
          error: {
            code: "ArtifactPathRejected",
            message: "Artifact path is not writable",
            hint: "Configure a writable artifact root.",
          },
        }),
      } as unknown as GxFileSystemProvider;

      await DiagramView.show({ gxName: "Customer" } as GxTreeItem, provider, extensionUri);
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retryable error page on canonical error envelope");
      assert.ok(
        handle.panel.webview.html.includes("Diagram Error: | Artifact path is not writable | Hint: Configure a writable artifact root. | Object: Customer"),
        `unexpected error HTML: ${handle.panel.webview.html}`,
      );
    });

    // Canonical ok envelope omitting mermaid
    await withMockWebviewPanel(async (handle) => {
      const provider = {
        callMcpTool: async () => ({
          status: "ok",
          code: "GraphGenerated",
          result: { nodes: 0, edges: 0 },
        }),
      } as unknown as GxFileSystemProvider;

      await DiagramView.show({ gxName: "Customer" } as GxTreeItem, provider, extensionUri);
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retryable error page when mermaid is omitted");
    });
  });

  test("HistoryView unwraps canonical envelopes for list and get_source diffs, supports legacy payloads, and formats canonical error envelopes", async () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/MyProc.prc.gx");
    const encodedSource = Buffer.from("msg('hello from rev 2')", "utf8").toString("base64");

    // Canonical list + canonical get_source + canonical get_source error
    await withMockWebviewPanel(async (handle) => {
      const updatedSources: Array<{ uri: vscode.Uri; content: string }> = [];
      const diffCalls: unknown[][] = [];
      const shownErrors: string[] = [];
      const originalExecuteCommand = vscode.commands.executeCommand;
      const originalShowError = vscode.window.showErrorMessage;
      (vscode.commands as any).executeCommand = async (cmd: string, ...args: unknown[]) => {
        if (cmd === "vscode.diff") {
          diffCalls.push(args);
          return undefined;
        }
        return originalExecuteCommand(cmd, ...args);
      };
      (vscode.window as any).showErrorMessage = async (msg: string) => {
        shownErrors.push(msg);
        return undefined;
      };

      try {
        const provider = {
          callMcpTool: async (_tool: string, args: any) => {
            if (args.action === "list") {
              return {
                status: "ok",
                target: "MyProc",
                code: "RevisionList",
                result: {
                  history: [
                    { version: 1, date: "2026-12-20", user: "alice", comment: "Initial" },
                    { version: 2, date: "2026-12-21", user: "bob", comment: "Fix" },
                  ],
                },
              };
            }
            if (args.action === "get_source" && args.versionId === 2) {
              return {
                status: "ok",
                target: "MyProc",
                code: "VersionSourceRead",
                result: {
                  source: encodedSource,
                  isBase64: true,
                  versionId: 2,
                },
              };
            }
            if (args.action === "get_source" && args.versionId === 1) {
              return {
                source: Buffer.from("msg('legacy rev 1')", "utf8").toString("base64"),
              };
            }
            return {
              status: "error",
              target: "MyProc",
              error: {
                code: "RevisionNotFound",
                message: "Revision #99 not found",
                hint: "Refresh history and try again.",
              },
            };
          },
        } as unknown as GxFileSystemProvider;
        const historyProvider = {
          clear() {},
          update(historyUri: vscode.Uri, content: string) {
            updatedSources.push({ uri: historyUri, content });
          },
        };

        await HistoryView.show(uri, provider, historyProvider);
        assert.ok(handle.panel.webview.html.includes("Revision History: MyProc"), "expected HistoryView table on canonical envelope");
        assert.ok(handle.panel.webview.html.includes("#2") && handle.panel.webview.html.includes("bob"), "expected revision rows rendered from result.history");

        await handle.emitMessage({ command: "viewDiff", versionId: 2, objName: "MyProc" });
        assert.strictEqual(updatedSources.length, 1);
        assert.strictEqual(updatedSources[0].content, "msg('hello from rev 2')");
        assert.strictEqual(diffCalls.length, 1);

        // Legacy bare get_source payload still works
        await handle.emitMessage({ command: "viewDiff", versionId: 1, objName: "MyProc" });
        assert.strictEqual(updatedSources.length, 2);
        assert.strictEqual(updatedSources[1].content, "msg('legacy rev 1')");
        assert.strictEqual(diffCalls.length, 2);

        // Canonical error envelope on get_source shows formatted error toast
        await handle.emitMessage({ command: "viewDiff", versionId: 99, objName: "MyProc" });
        assert.strictEqual(shownErrors.length, 1);
        assert.ok(
          shownErrors[0].includes("History Error: | Revision #99 not found | Hint: Refresh history and try again. | Object: MyProc"),
          `unexpected diff error toast: ${shownErrors[0]}`,
        );
      } finally {
        (vscode.commands as any).executeCommand = originalExecuteCommand;
        (vscode.window as any).showErrorMessage = originalShowError;
      }
    });

    // Canonical error envelope on list
    await withMockWebviewPanel(async (handle) => {
      const provider = {
        callMcpTool: async () => ({
          status: "error",
          target: "MyProc",
          error: {
            code: "HistoryUnavailable",
            message: "KB history store is offline",
          },
        }),
      } as unknown as GxFileSystemProvider;

      await HistoryView.show(uri, provider, { clear() {}, update() {} });
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retryable error page on canonical HistoryView error");
      assert.ok(
        handle.panel.webview.html.includes("History Error: | KB history store is offline | Object: MyProc"),
        "expected formatted canonical error message in HistoryView",
      );
    });
  });

  test("PropertiesView unwraps canonical envelopes, rejects missing properties or error envelopes, and validates set outcomes with isMcpSuccessResponse", async () => {
    // Canonical get + canonical set success + canonical set error
    await withMockWebviewPanel(async (handle) => {
      const shownErrors: string[] = [];
      const originalShowError = vscode.window.showErrorMessage;
      (vscode.window as any).showErrorMessage = async (msg: string) => {
        shownErrors.push(msg);
        return undefined;
      };

      try {
        let setCalls = 0;
        const provider = {
          callMcpTool: async (_tool: string, args: any) => {
            if (args.action === "get") {
              return {
                status: "ok",
                target: "Transaction:Customer",
                code: "PropertiesRead",
                result: {
                  properties: [
                    { name: "Description", value: "Customer" },
                    { name: "ExposeNamespace", value: "True", options: ["True", "False"] },
                  ],
                },
              };
            }
            if (args.action === "set") {
              setCalls++;
              if (setCalls === 1) {
                return {
                  status: "ok",
                  target: "Transaction:Customer",
                  code: "PropertyApplied",
                  result: { property: args.propertyName, value: args.value },
                };
              }
              return {
                status: "error",
                target: "Transaction:Customer",
                error: {
                  code: "ReadOnlyProperty",
                  message: "Property Description is read-only",
                  hint: "Unlock the object first.",
                },
              };
            }
            return undefined;
          },
        } as unknown as GxFileSystemProvider;

        await PropertiesView.show("Transaction:Customer", null, provider);
        const updateMsg = handle.postedMessages.find((m: any) => m.type === "update") as any;
        assert.ok(updateMsg, "expected update message on canonical PropertiesView get");
        assert.strictEqual(updateMsg.properties.length, 2);
        assert.strictEqual(updateMsg.properties[0].name, "Description");

        // Save success on canonical { status: "ok" }
        await handle.emitMessage({ command: "setProperty", name: "Description", value: "Clients" });
        const saveSuccess = handle.postedMessages.find((m: any) => m.type === "saveSuccess") as any;
        assert.ok(saveSuccess, "expected saveSuccess on canonical ok response");
        assert.strictEqual(saveSuccess.name, "Description");
        assert.strictEqual(saveSuccess.value, "Clients");

        // Save failure on canonical { status: "error", error: {...} }
        await handle.emitMessage({ command: "setProperty", name: "Description", value: "Invalid" });
        const saveError = handle.postedMessages.find((m: any) => m.type === "saveError") as any;
        assert.ok(saveError, "expected saveError on canonical error response");
        assert.strictEqual(saveError.name, "Description");
        assert.ok(
          saveError.message.includes("Failed to set property: | Property Description is read-only | Hint: Unlock the object first. | Object: Transaction:Customer"),
          `unexpected saveError message: ${saveError.message}`,
        );
        assert.strictEqual(shownErrors.length, 1);
      } finally {
        (vscode.window as any).showErrorMessage = originalShowError;
      }
    });

    // Missing properties field on { status: "ok", result: {} } renders retryable error page instead of empty list
    await withMockWebviewPanel(async (handle) => {
      const provider = {
        callMcpTool: async () => ({
          status: "ok",
          target: "Transaction:Customer",
          code: "PropertiesRead",
          result: {},
        }),
      } as unknown as GxFileSystemProvider;

      await PropertiesView.show("Transaction:Customer", null, provider);
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retryable error page when properties array is missing");
      assert.strictEqual(
        handle.postedMessages.some((m: any) => m.type === "update"),
        false,
        "must not post empty update when properties field is missing",
      );
    });

    // Canonical error envelope on get renders retryable error page
    await withMockWebviewPanel(async (handle) => {
      const provider = {
        callMcpTool: async () => ({
          status: "error",
          target: "Transaction:Customer",
          error: {
            code: "ObjectNotFound",
            message: "Transaction Customer not found",
          },
        }),
      } as unknown as GxFileSystemProvider;

      await PropertiesView.show("Transaction:Customer", null, provider);
      assert.ok(handle.panel.webview.html.includes('id="btn-retry"'), "expected retryable error page on canonical PropertiesView error");
      assert.ok(
        handle.panel.webview.html.includes("Properties Error: | Transaction Customer not found | Object: Transaction:Customer"),
        "expected formatted canonical error message in PropertiesView",
      );
    });
  });
});
