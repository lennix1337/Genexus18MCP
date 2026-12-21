import * as assert from "assert";
import * as vscode from "vscode";
import { DiagramView } from "../../webviews/DiagramView";
import { HistoryView } from "../../webviews/HistoryView";
import { IndexView } from "../../webviews/IndexView";
import { LayoutView } from "../../webviews/LayoutView";
import { PropertiesView } from "../../webviews/PropertiesView";
import { StructureView } from "../../webviews/StructureView";
import {
  flexShellCss,
  liveRegionMarkup,
  liveRegionScript,
  scriptNonceCsp,
} from "../../utils/webviewHtml";

const CSP_SOURCE = "vscode-webview://test";
const NONCE = "A11YNONCE123==";

suite("Webviews - accessibility flex shell, live regions, iframe title, and diagram summary", function () {
  this.timeout(10000);

  test("webviewHtml exports flex-column shell CSS, live-region helpers, and nonce-only script CSP", () => {
    const css = flexShellCss();
    assert.ok(/display:\s*flex/.test(css), "expected flex display on shell");
    assert.ok(/flex-direction:\s*column/.test(css), "expected flex-direction: column");
    assert.ok(/height:\s*100vh/.test(css), "expected height: 100vh on body");
    assert.ok(/flex-wrap:\s*wrap/.test(css), "expected wrapping headers/toolbars");
    assert.ok(/min-height:\s*0/.test(css), "expected min-height: 0 on flex scroll container");
    assert.ok(/overflow:\s*auto/.test(css), "expected overflow: auto on flex scroll container");
    assert.ok(
      /\.webview-main\s*\{[^}]*scroll-padding-top:\s*var\(--nexus-scroll-padding-top,\s*0px\)/.test(css),
      "expected scroll-padding-top custom property hook on .webview-main",
    );
    assert.ok(/\.table-scroll-wrapper[\s\S]*overflow-x:\s*auto/.test(css), "expected horizontal table scroll wrapper");
    assert.ok(/\.table-scroll-wrapper[\s\S]*max-width:\s*100%/.test(css), "expected max-width: 100% on table scroll wrapper");

    const markup = liveRegionMarkup();
    assert.ok(markup.includes('role="status"'), "expected polite status live region");
    assert.ok(markup.includes('aria-live="polite"'), "expected aria-live=polite");
    assert.ok(markup.includes('role="alert"'), "expected assertive alert live region");
    assert.ok(markup.includes('aria-live="assertive"'), "expected aria-live=assertive");
    assert.ok((markup.match(/aria-atomic="true"/g) ?? []).length === 2, "expected aria-atomic=true on both regions");

    const script = liveRegionScript();
    assert.ok(script.includes("function announceLive("), "expected announceLive helper");
    assert.ok(!script.includes(".focus("), "live-region announcements must not shift focus");

    const csp = scriptNonceCsp(CSP_SOURCE, NONCE);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), "script-src must not allow unsafe-inline");
  });

  test("StructureView, IndexView, and PropertiesView adopt flex shell and pre-mounted live regions", () => {
    const views: Array<[string, string]> = [
      ["StructureView (editable)", StructureView.getHtml("Invoice", false, CSP_SOURCE, NONCE)],
      ["StructureView (read-only)", StructureView.getHtml("Invoice", true, CSP_SOURCE, NONCE)],
      ["IndexView", IndexView.getHtml("Invoice", CSP_SOURCE, NONCE)],
      ["PropertiesView", PropertiesView.getHtml("Invoice", "Grid1", CSP_SOURCE, NONCE)],
    ];

    for (const [name, html] of views) {
      assert.ok(!/body\s*\{[^}]*overflow:\s*hidden/.test(html), `${name}: body must not set overflow: hidden`);
      assert.ok(!/height:\s*calc\(100vh\s*-/.test(html), `${name}: must not lock container height with calc(100vh - ...)`);
      assert.ok(/flex-direction:\s*column/.test(html), `${name}: expected flex-column shell`);
      assert.ok(/flex-wrap:\s*wrap/.test(html), `${name}: expected wrapping header/toolbar`);
      assert.ok(/min-height:\s*0/.test(html), `${name}: expected min-height: 0 on main scroll area`);
      assert.ok(html.includes('role="status"') && html.includes('aria-live="polite"'), `${name}: expected polite live region`);
      assert.ok(html.includes('role="alert"') && html.includes('aria-live="assertive"'), `${name}: expected assertive live region`);
      assert.ok(html.includes("announceLive("), `${name}: expected live-region announcements in script`);
    }
  });

  test("PropertiesView wires loading, empty, saving, saveSuccess, and saveError live announcements", () => {
    const html = PropertiesView.getHtml("Customer", "CustomerName", CSP_SOURCE, NONCE);
    assert.ok(html.includes("Loading properties..."), "expected loading announcement");
    assert.ok(html.includes("No properties available."), "expected empty announcement");
    assert.ok(html.includes("Saving "), "expected saving announcement");
    assert.ok(html.includes("data.type === 'saveSuccess'"), "expected saveSuccess handler");
    assert.ok(html.includes("data.type === 'saveError'"), "expected saveError handler");
  });

  test("HistoryView removes table overflow: hidden and wraps table in horizontal scroll container", () => {
    const html = HistoryView.getHtml("Customer", "", CSP_SOURCE, NONCE);
    const tableRule = /\btable\s*\{([^}]*)\}/.exec(html)?.[1] ?? "";
    assert.ok(!/overflow:\s*hidden/.test(tableRule), "HistoryView table must not clip with overflow: hidden");
    assert.ok(
      /<div class="table-scroll-wrapper[^"]*">[\s\S]*<table[\s\S]*<\/table>[\s\S]*<\/div>/.test(html),
      "HistoryView must wrap <table> inside .table-scroll-wrapper",
    );
    assert.ok(/\.table-scroll-wrapper[\s\S]*overflow-x:\s*auto/.test(html), "expected overflow-x: auto rule");
  });

  test("LayoutView uses flex shell and renders an escaped descriptive title on the sandboxed iframe", () => {
    const panel = vscode.window.createWebviewPanel(
      "gxLayoutA11yTest",
      "Layout A11y Test",
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );

    try {
      const sdkHtml = "<html><body><h1>Preview</h1></body></html>";

      const withName = LayoutView.buildHtml(panel.webview, sdkHtml, 'Invoice "Main" <1>');
      assert.ok(!/height:\s*calc\(100%\s*-/.test(withName), "LayoutView must not use fixed calc(100% - 24px) height");
      assert.ok(/flex-direction:\s*column/.test(withName), "LayoutView must use flex-column shell");
      assert.ok(/min-height:\s*0/.test(withName), "LayoutView iframe must allow flex shrinking with min-height: 0");
      assert.ok(
        /<iframe[^>]*\btitle="Invoice &quot;Main&quot; &lt;1&gt; layout preview \(read-only\)"/.test(withName),
        "LayoutView iframe title must include escaped object name",
      );
      assert.ok(/<iframe[^>]*\bsandbox="allow-scripts"/.test(withName), "LayoutView must keep sandbox=allow-scripts");
      assert.ok(!/allow-same-origin/.test(withName), "LayoutView must not grant allow-same-origin");

      const withoutName = LayoutView.buildHtml(panel.webview, sdkHtml);
      assert.ok(
        /<iframe[^>]*\btitle="Layout preview \(read-only\)"/.test(withoutName),
        "LayoutView iframe must provide a safe default title when objName is omitted",
      );
    } finally {
      panel.dispose();
    }
  });

  test("DiagramView labels Mermaid SVG and provides collapsible text alternative", () => {
    const panel = vscode.window.createWebviewPanel(
      "gxDiagramA11yTest",
      "Diagram A11y Test",
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );

    try {
      const source = 'graph TD;\n  Customer --> Invoice;\n  Invoice --> LineItem;';
      const html = DiagramView.buildHtml(panel.webview, vscode.Uri.file(__dirname), source, 'Customer</script><img src=x>');

      assert.ok(!/script-src[^;]*unsafe-inline/.test(html), "DiagramView must not allow unsafe-inline scripts");
      assert.ok(!html.includes("<img src=x>"), "DiagramView must escape objName in HTML and script");
      assert.ok(html.includes("setAttribute('role', 'img')"), "DiagramView script must set role=img on rendered SVG");
      assert.ok(html.includes("createElementNS(svgNs, 'title')"), "DiagramView script must create SVG <title>");
      assert.ok(html.includes("createElementNS(svgNs, 'desc')"), "DiagramView script must create SVG <desc>");
      assert.ok(html.includes("setAttribute('aria-labelledby', 'diagram-svg-title')"), "DiagramView script must set aria-labelledby");
      assert.ok(
        html.includes("setAttribute('aria-describedby', 'diagram-svg-desc diagram-text-summary')"),
        "DiagramView script must link SVG to diagram-text-summary via aria-describedby",
      );
      assert.ok(
        /<details[^>]*\bid="diagram-text-summary"[\s\S]*<summary>Diagram text summary<\/summary>[\s\S]*<pre class="diagram-source-fallback"><code>[\s\S]*Customer --&gt; Invoice;[\s\S]*<\/code><\/pre>[\s\S]*<\/details>/.test(html),
        "DiagramView must render a collapsible <details> block with escaped diagram source",
      );
    } finally {
      panel.dispose();
    }
  });
});
