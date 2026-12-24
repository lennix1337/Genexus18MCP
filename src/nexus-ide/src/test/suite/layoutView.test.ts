import * as assert from "assert";
import * as vscode from "vscode";
import { messagePage } from "../../utils/webviewHtml";
import { LayoutView } from "../../webviews/LayoutView";

suite("LayoutView - CSP + sandboxed iframe containment", () => {
  test("generated OUTER HTML has a CSP meta, shell landmarks, and wraps the SDK HTML in a sandboxed iframe", () => {
    const panel = vscode.window.createWebviewPanel(
      "gxLayoutTest",
      "Layout Test",
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );

    try {
      const sdkHtml = "<html><body><h1>Layout &amp; \"quoted\" content</h1></body></html>";
      const html = LayoutView.buildHtml(panel.webview, sdkHtml, "Customer");

      assert.ok(
        /Content-Security-Policy/.test(html),
        "expected a Content-Security-Policy meta tag in the generated OUTER HTML",
      );
      assert.ok(
        html.includes('<html lang="en">'),
        "expected <html lang=\"en\"> on LayoutView outer shell",
      );
      assert.ok(
        html.includes("<title>Customer layout preview (read-only)</title>"),
        "expected descriptive escaped <title> on LayoutView outer shell",
      );
      assert.strictEqual(
        (html.match(/<main\b/g) ?? []).length,
        1,
        "expected exactly one <main> landmark in LayoutView outer shell",
      );
      assert.ok(
        /<h1\b[^>]*>Customer layout preview \(read-only\)<\/h1>/.test(html),
        "expected top-level <h1> in LayoutView outer shell",
      );
      assert.ok(
        /<style\s+nonce="[^"]+">/.test(html),
        "expected nonce attribute on LayoutView <style> block",
      );
      assert.ok(
        /<iframe[^>]*\bsandbox="[^"]*"/.test(html),
        "expected an <iframe> with a sandbox attribute",
      );
      assert.ok(/srcdoc="/.test(html), "expected the SDK HTML to be carried via srcdoc");
      assert.ok(
        !/allow-same-origin/.test(html),
        "expected sandbox to NOT grant allow-same-origin (containment)",
      );
      assert.ok(/read-only/i.test(html), "expected an honest read-only preview label");
    } finally {
      panel.dispose();
    }
  });

  test("English loading and error pages emitted via messagePage include full shell metadata", () => {
    const loading = messagePage("Loading layout for Customer...", {
      lang: "en",
      title: "Customer - Loading Layout",
    });
    assert.ok(loading.includes('<html lang="en">'), "expected lang=\"en\"");
    assert.ok(loading.includes("<title>Customer - Loading Layout</title>"), "expected descriptive title");
    assert.ok(/<main\b[^>]*>[\s\S]*<h1>Loading layout for Customer\.\.\.<\/h1>[\s\S]*<\/main>/.test(loading), "expected <h1> inside <main>");
  });
});
