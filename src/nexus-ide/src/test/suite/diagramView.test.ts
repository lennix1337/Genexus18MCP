import * as assert from "assert";
import * as vscode from "vscode";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { DiagramView } from "../../webviews/DiagramView";

suite("DiagramView - CSP + local mermaid", function () {
  // Headroom justified by measurement and scoped to this suite, not the runner (same approach as
  // GxInlineCompletionItemProvider): on an idle host the test finishes in well under 100 ms, but it
  // creates a real webview panel, and on a host contended by the other validation lanes the extension
  // host reported "Extension host is unresponsive" and the test exceeded mocha's 2000 ms default
  // although the generated HTML was correct. The global timeout is untouched so the other tests are
  // not slowed or masked; a real hang still fails, only after 10 s.
  this.timeout(10000);

  test("generated HTML has a Content-Security-Policy meta and no remote script src", () => {
    const panel = vscode.window.createWebviewPanel(
      "gxDiagramTest",
      "Diagram Test",
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );

    try {
      const extensionUri = vscode.Uri.joinPath(vscode.Uri.file(__dirname), "..", "..", "..");
      const asset = vscode.Uri.joinPath(extensionUri, "resources", "mermaid.min.js");
      const hash = createHash("sha256").update(readFileSync(asset.fsPath)).digest("hex");
      assert.strictEqual(hash, "336df803d87a38b70a01e736e666c8f7601d2ce42f5e47c8fafe5d721074b9a3");
      const html = DiagramView.buildHtml(panel.webview, extensionUri, "graph TD; A-->B;");

      assert.ok(
        /Content-Security-Policy/.test(html),
        "expected a Content-Security-Policy meta tag in the generated HTML",
      );
      assert.ok(!/cdn\.jsdelivr\.net/.test(html), "expected no jsdelivr CDN reference");
      assert.ok(/mermaid\.min\.js/.test(html), "expected the vendored local mermaid asset to be referenced");
      assert.ok(/nonce-/.test(html), "expected a per-render CSP nonce");
      assert.ok(/graph TD; A--&gt;B;/.test(html), "expected the mermaid diagram source to be inlined (HTML-escaped)");
      assert.ok(html.includes("--vscode-editor-background"), "expected shared VS Code theme stylesheet");
      assert.ok(html.includes("body.vscode-high-contrast"), "expected high-contrast dark rules");
      assert.ok(html.includes("body.vscode-high-contrast-light"), "expected high-contrast light rules");
      assert.ok(!/theme:\s*['"]default['"]\s*,\s*look:/.test(html), "mermaid theme must not be hardcoded to 'default'");
      assert.ok(html.includes("vscode-dark"), "expected detection of vscode-dark body class");
      assert.ok(html.includes("vscode-high-contrast"), "expected detection of vscode-high-contrast body class");
      assert.ok(html.includes("vscode-high-contrast-light"), "expected detection of vscode-high-contrast-light body class");
      assert.ok(html.includes("MutationObserver"), "expected MutationObserver to re-render on VS Code theme switches");
      assert.ok(html.includes("data-processed"), "expected reset of data-processed when re-rendering");
      const styleBlocks = html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? [];
      assert.ok(styleBlocks.length > 0, "expected a <style> block");
      for (const block of styleBlocks) {
        assert.ok(!/#[0-9a-f]{3,8}\b/i.test(block), "DiagramView <style> must not contain hardcoded hex colors");
      }
    } finally {
      panel.dispose();
    }
  });
});
