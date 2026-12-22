import * as assert from "assert";
import * as vscode from "vscode";
import { DiagramView } from "../../webviews/DiagramView";
import { HistoryView, parseViewDiffMessage } from "../../webviews/HistoryView";
import { IndexView } from "../../webviews/IndexView";
import { LayoutView } from "../../webviews/LayoutView";
import { PropertiesView, parseSetPropertyMessage } from "../../webviews/PropertiesView";
import { StructureView, parseSaveMessage } from "../../webviews/StructureView";
import { messagePage, renderWebviewShell, webviewBaseStyles } from "../../utils/webviewHtml";

const CSP_SOURCE = "vscode-webview://test";
const NONCE = "TESTNONCE123==";
const PAYLOAD = `<img src=x onerror=alert(1)></h1><script>alert(1)</script>`;

const pages: Array<[string, string]> = [
  ["HistoryView", HistoryView.getHtml(PAYLOAD, "", CSP_SOURCE, NONCE)],
  ["IndexView", IndexView.getHtml(PAYLOAD, CSP_SOURCE, NONCE)],
  ["PropertiesView", PropertiesView.getHtml(PAYLOAD, PAYLOAD, CSP_SOURCE, NONCE)],
  ["StructureView (editable)", StructureView.getHtml(PAYLOAD, false, CSP_SOURCE, NONCE)],
  ["StructureView (read-only)", StructureView.getHtml(PAYLOAD, true, CSP_SOURCE, NONCE)],
];

function directive(html: string, name: string): string {
  const csp = /Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1] ?? "";
  return csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";
}

suite("Webviews - script CSP, escaping and message validation", () => {
  for (const [name, html] of pages) {
    test(`${name}: script-src is nonce-only, no inline handlers, names escaped`, () => {
      const scriptSrc = directive(html, "script-src");
      assert.strictEqual(scriptSrc, `script-src 'nonce-${NONCE}'`);
      assert.ok(!/script-src[^;]*unsafe-inline/.test(html), "script-src must not allow 'unsafe-inline'");

      const scriptTags = html.match(/<script\b[^>]*>/g) ?? [];
      assert.ok(scriptTags.length > 0, "expected an inline script");
      for (const tag of scriptTags) {
        assert.ok(tag.includes(`nonce="${NONCE}"`), `script tag without nonce: ${tag}`);
      }

      assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), "inline event-handler attribute found");
      assert.ok(!html.includes(PAYLOAD), "object name must not be interpolated unescaped");
      assert.ok(!html.includes("<img src=x"), "object name must not inject markup");
    });
  }

  test("HistoryView: row buttons carry data-version and the script wires the click", () => {
    const html = HistoryView.getHtml(
      "OBJ",
      `<button class="diff-btn" data-version="3">x</button>`,
      CSP_SOURCE,
      NONCE,
    );
    assert.ok(html.includes('data-version="3"'));
    assert.ok(/addEventListener\('click'/.test(html));
  });

  test("HistoryView: object name embedded in the script cannot close the script tag", () => {
    const html = HistoryView.getHtml("</script><b>", "", CSP_SOURCE, NONCE);
    assert.strictEqual((html.match(/<\/script>/g) ?? []).length, 1);
  });

  test("DiagramView: mermaid source is escaped and round-trips through entity decoding", () => {
    const panel = vscode.window.createWebviewPanel(
      "gxDiagramEscTest",
      "Diagram Escape Test",
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );
    try {
      const source = `graph TD; A["</pre><script>alert(1)</script>"]-->B;`;
      const html = DiagramView.buildHtml(panel.webview, vscode.Uri.file(__dirname), source);
      const body = /<pre class="mermaid">([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? "";
      assert.ok(!body.includes("<script>") && !body.includes("</pre>"), "markup must be escaped");
      const decoded = body
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");
      assert.strictEqual(decoded.trim(), source);
      assert.ok(!/script-src[^;]*unsafe-inline/.test(html));
    } finally {
      panel.dispose();
    }
  });

  test("messagePage: escapes text and carries a CSP that blocks scripts", () => {
    const html = messagePage(PAYLOAD);
    assert.ok(!html.includes("<img"));
    assert.ok(!html.includes("<script>"));
    assert.ok(/default-src 'none'/.test(html));
    assert.strictEqual(directive(html, "script-src"), "");
    assert.ok(html.includes("--vscode-editor-background"), "messagePage must include shared theme tokens");
    assert.ok(html.includes("body.vscode-high-contrast"), "messagePage must include high-contrast overrides");
    assert.ok(/<html\s+lang="en">/.test(html), "messagePage must default to lang=en");
    assert.ok(/<title>[^<]+<\/title>/.test(html), "messagePage must emit an escaped <title>");
    assert.ok(/<main\b[^>]*>[\s\S]*<h1>[\s\S]*<\/h1>[\s\S]*<\/main>/.test(html), "messagePage must wrap <h1> inside <main>");

    const ptHtml = messagePage("Carregando Layout...", { lang: "pt-BR", title: "Customer - Carregando" });
    assert.ok(/<html\s+lang="pt-BR">/.test(ptHtml), "messagePage must honor custom lang");
    assert.ok(ptHtml.includes("<title>Customer - Carregando</title>"), "messagePage must honor custom title");
  });

  test("renderWebviewShell: escapes lang and title, wraps bodyHtml in <main>, and includes .sr-only", () => {
    const html = renderWebviewShell({
      lang: `pt-BR" onclick="x`,
      title: `My <View> & "Title"`,
      csp: `default-src 'none'; style-src 'nonce-ABC';`,
      styleNonce: "ABC",
      bodyHtml: "<h1>Hello</h1>",
    });
    assert.ok(html.startsWith("<!DOCTYPE html>"), "expected DOCTYPE");
    assert.ok(html.includes(`<html lang="pt-BR&quot; onclick=&quot;x">`), "lang must be HTML-escaped");
    assert.ok(html.includes(`<title>My &lt;View&gt; &amp; &quot;Title&quot;</title>`), "title must be HTML-escaped");
    assert.ok(html.includes(`<style nonce="ABC">`), "styleNonce must be applied to <style>");
    assert.ok(html.includes(".sr-only"), "shared .sr-only utility must be included");
    assert.ok(/<main>[\s\S]*<h1>Hello<\/h1>[\s\S]*<\/main>/.test(html), "bodyHtml must be wrapped in <main>");
    assert.strictEqual(directive(html, "style-src"), "style-src 'nonce-ABC'");
  });

  test("All webviews emit lang, escaped <title>, one <main> landmark, and top-level <h1>", () => {
    const expectedLangs: Array<[string, string, string]> = [
      ["HistoryView", HistoryView.getHtml("Customer", "", CSP_SOURCE, NONCE), "pt-BR"],
      ["IndexView", IndexView.getHtml("Customer", CSP_SOURCE, NONCE), "en"],
      ["PropertiesView", PropertiesView.getHtml("Customer", "Caption", CSP_SOURCE, NONCE), "en"],
      ["StructureView (editable)", StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE), "en"],
      ["StructureView (read-only)", StructureView.getHtml("Customer", true, CSP_SOURCE, NONCE), "en"],
    ];

    for (const [name, html, expectedLang] of expectedLangs) {
      assert.ok(
        html.includes(`<html lang="${expectedLang}">`),
        `${name}: expected <html lang="${expectedLang}">`,
      );
      const titleMatch = /<title>([^<]+)<\/title>/.exec(html);
      assert.ok(titleMatch && titleMatch[1].trim().length > 0, `${name}: expected non-empty <title>`);
      const mainTags = html.match(/<main\b/g) ?? [];
      assert.strictEqual(mainTags.length, 1, `${name}: expected exactly one <main> landmark`);
      assert.ok(/<h1\b[^>]*>[\s\S]*?<\/h1>/.test(html), `${name}: expected a top-level <h1>`);
    }

    const panel = vscode.window.createWebviewPanel(
      "gxDiagramA11yShellTest",
      "Diagram Shell Test",
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );
    try {
      const html = DiagramView.buildHtml(panel.webview, vscode.Uri.file(__dirname), "graph TD; A-->B;", "Customer");
      assert.ok(html.includes('<html lang="en">'), "DiagramView: expected <html lang=\"en\">");
      assert.ok(html.includes("<title>Customer diagram</title>"), "DiagramView: expected descriptive <title>");
      assert.strictEqual((html.match(/<main\b/g) ?? []).length, 1, "DiagramView: expected one <main> landmark");
      assert.ok(/<h1\b[^>]*>Customer diagram<\/h1>/.test(html), "DiagramView: expected <h1>");
    } finally {
      panel.dispose();
    }
  });

  test("HistoryView, IndexView, and StructureView tables include caption, scope=\"col\", and hidden decorative icons", () => {
    const historyHtml = HistoryView.getHtml("Customer", "", CSP_SOURCE, NONCE);
    assert.ok(!/<h2\b/.test(historyHtml), "HistoryView must start at <h1> rather than <h2>");
    assert.ok(/<caption\b[^>]*>[\s\S]*Customer[\s\S]*<\/caption>/.test(historyHtml), "HistoryView table must have a <caption>");
    const historyThs = historyHtml.match(/<th\b[^>]*>/g) ?? [];
    assert.strictEqual(historyThs.length, 5, "HistoryView expected 5 <th> headers");
    for (const th of historyThs) {
      assert.ok(th.includes('scope="col"'), `HistoryView <th> missing scope="col": ${th}`);
    }

    const indexHtml = IndexView.getHtml("Customer", CSP_SOURCE, NONCE);
    assert.ok(/<header\b[^>]*>[\s\S]*<h1>Indexes for Customer<\/h1>[\s\S]*<\/header>/.test(indexHtml), "IndexView must render <h1> inside <header>");
    assert.ok(indexHtml.includes('<caption class="sr-only">Indexes for '), "IndexView table must define a <caption>");
    const indexThs = indexHtml.match(/<th\b[^>]*>/g) ?? [];
    assert.strictEqual(indexThs.length, 3, "IndexView expected 3 <th> headers");
    for (const th of indexThs) {
      assert.ok(th.includes('scope="col"'), `IndexView <th> missing scope="col": ${th}`);
    }
    const indexSvgs = indexHtml.match(/<svg\b[^>]*>/g) ?? [];
    assert.strictEqual(indexSvgs.length, 2, "IndexView expected key and file decorative SVGs");
    for (const svg of indexSvgs) {
      assert.ok(svg.includes('aria-hidden="true"'), `IndexView SVG missing aria-hidden="true": ${svg}`);
      assert.ok(svg.includes('focusable="false"'), `IndexView SVG missing focusable="false": ${svg}`);
    }

    const structureHtml = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assert.ok(structureHtml.includes('<caption class="sr-only">'), "StructureView table must define a <caption>");
    const structureThs = structureHtml.match(/<th\b[^>]*>/g) ?? [];
    assert.strictEqual(structureThs.length, 6, "StructureView expected 6 <th> headers");
    for (const th of structureThs) {
      assert.ok(th.includes('scope="col"'), `StructureView <th> missing scope="col": ${th}`);
    }
    assert.ok(
      structureHtml.includes('<th class="actions-cell" scope="col"><span class="sr-only">Actions</span></th>'),
      "StructureView must expose visually hidden Actions column header",
    );
    assert.ok(/id="btn-add-attr"><svg\b[^>]*aria-hidden="true"/.test(structureHtml), "StructureView Attr icon must be aria-hidden");
    assert.ok(/id="btn-add-level"><svg\b[^>]*aria-hidden="true"/.test(structureHtml), "StructureView Level icon must be aria-hidden");
    assert.ok(/id="btn-save"><svg\b[^>]*aria-hidden="true"/.test(structureHtml), "StructureView Save icon must be aria-hidden");
    const structureSvgs = structureHtml.match(/<svg\b[^>]*>/g) ?? [];
    for (const svg of structureSvgs) {
      assert.ok(svg.includes('aria-hidden="true"') && svg.includes('focusable="false"'), `StructureView SVG must be hidden and non-focusable: ${svg}`);
    }

    const propsHtml = PropertiesView.getHtml("Customer", "Caption", CSP_SOURCE, NONCE);
    assert.ok(!/<h3\b/.test(propsHtml), "PropertiesView must start at <h1> rather than <h3>");
    assert.ok(/<header\b[^>]*>[\s\S]*<h1>Caption<\/h1>[\s\S]*<\/header>/.test(propsHtml), "PropertiesView must render <h1> inside <header>");
  });

  test("webviewBaseStyles maps required VS Code theme and high-contrast tokens without hardcoded hex colors", () => {
    const css = webviewBaseStyles();
    const requiredTokens = [
      "--vscode-editor-foreground",
      "--vscode-editor-background",
      "--vscode-descriptionForeground",
      "--vscode-input-border",
      "--vscode-errorForeground",
      "--vscode-testing-iconPassed",
      "--vscode-editorWarning-foreground",
      "--vscode-symbolIcon-keyForeground",
      "--vscode-focusBorder",
      "--vscode-contrastBorder",
      "--vscode-contrastActiveBorder",
      "body.vscode-light:not(.vscode-high-contrast-light)",
      "body.vscode-high-contrast",
      "body.vscode-high-contrast-light",
    ];
    for (const token of requiredTokens) {
      assert.ok(css.includes(token), `expected shared stylesheet to reference ${token}`);
    }
    assert.ok(!/#[0-9a-f]{3,8}\b/i.test(css), "shared stylesheet must not contain hardcoded hex colors");
    assert.ok(!/opacity\s*:\s*0?\.[0-9]+/i.test(css), "shared stylesheet must not contain contrast-reducing opacity");
  });

  for (const [name, html] of pages) {
    test(`${name}: uses shared VS Code theme tokens with no hardcoded hex colors or low opacity`, () => {
      assert.ok(html.includes("--vscode-editor-background"), `${name}: missing shared --vscode-editor-background`);
      assert.ok(html.includes("--vscode-editor-foreground"), `${name}: missing shared --vscode-editor-foreground`);
      assert.ok(html.includes("body.vscode-high-contrast"), `${name}: missing high-contrast dark override`);
      assert.ok(html.includes("body.vscode-high-contrast-light"), `${name}: missing high-contrast light override`);

      const styleBlocks = html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? [];
      assert.ok(styleBlocks.length > 0, `${name}: expected a <style> block`);
      for (const block of styleBlocks) {
        assert.ok(!/#[0-9a-f]{3,8}\b/i.test(block), `${name}: hardcoded hex color found in <style>`);
        assert.ok(!/opacity\s*:\s*0?\.[0-9]+/i.test(block), `${name}: low opacity found in <style>`);
      }

      const inlineStyles = html.match(/style="[^"]*"/gi) ?? [];
      for (const attr of inlineStyles) {
        assert.ok(!/#[0-9a-f]{3,8}\b/i.test(attr), `${name}: hardcoded hex color found in inline ${attr}`);
        assert.ok(!/opacity\s*:\s*0?\.[0-9]+/i.test(attr), `${name}: low opacity found in inline ${attr}`);
      }
    });
  }

  test("LayoutView: uses shared VS Code theme tokens with no hardcoded hex colors or low opacity", () => {
    const panel = vscode.window.createWebviewPanel(
      "gxLayoutThemeSecTest",
      "Layout Theme Security Test",
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );
    try {
      const html = LayoutView.buildHtml(panel.webview, "<html><body>Layout</body></html>", "Customer");
      assert.ok(html.includes("--vscode-editor-background"), "LayoutView: missing shared --vscode-editor-background");
      assert.ok(html.includes("--vscode-editor-foreground"), "LayoutView: missing shared --vscode-editor-foreground");
      assert.ok(html.includes("body.vscode-light:not(.vscode-high-contrast-light)"), "LayoutView: missing light-theme override");
      assert.ok(html.includes("body.vscode-high-contrast"), "LayoutView: missing high-contrast dark override");
      assert.ok(html.includes("body.vscode-high-contrast-light"), "LayoutView: missing high-contrast light override");

      const styleBlocks = html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? [];
      assert.ok(styleBlocks.length > 0, "LayoutView: expected a <style> block");
      for (const block of styleBlocks) {
        assert.ok(!/#[0-9a-f]{3,8}\b/i.test(block), "LayoutView: hardcoded hex color found in <style>");
        assert.ok(!/opacity\s*:\s*0?\.[0-9]+/i.test(block), "LayoutView: low opacity found in <style>");
      }
    } finally {
      panel.dispose();
    }
  });

  test("parseViewDiffMessage accepts only a viewDiff for the panel's object with an integer version", () => {
    assert.strictEqual(parseViewDiffMessage({ command: "viewDiff", versionId: 4, objName: "A" }, "A"), 4);
    assert.strictEqual(parseViewDiffMessage({ command: "viewDiff", versionId: 0, objName: "A" }, "A"), 0);
    assert.strictEqual(parseViewDiffMessage({ command: "viewDiff", versionId: 4, objName: "B" }, "A"), undefined);
    assert.strictEqual(parseViewDiffMessage({ command: "other", versionId: 4, objName: "A" }, "A"), undefined);
    assert.strictEqual(parseViewDiffMessage({ command: "viewDiff", versionId: "4", objName: "A" }, "A"), undefined);
    assert.strictEqual(parseViewDiffMessage({ command: "viewDiff", versionId: -1, objName: "A" }, "A"), undefined);
    assert.strictEqual(parseViewDiffMessage({ command: "viewDiff", versionId: 1.5, objName: "A" }, "A"), undefined);
    assert.strictEqual(parseViewDiffMessage(null, "A"), undefined);
    assert.strictEqual(parseViewDiffMessage("viewDiff", "A"), undefined);
  });

  test("parseSetPropertyMessage accepts only known property names with string values", () => {
    const known = new Set(["Width", "Caption"]);
    assert.deepStrictEqual(
      parseSetPropertyMessage({ command: "setProperty", name: "Width", value: "10" }, known),
      { name: "Width", value: "10" },
    );
    assert.strictEqual(parseSetPropertyMessage({ command: "setProperty", name: "Evil", value: "1" }, known), undefined);
    assert.strictEqual(parseSetPropertyMessage({ command: "setProperty", name: "Width", value: 10 }, known), undefined);
    assert.strictEqual(parseSetPropertyMessage({ command: "x", name: "Width", value: "1" }, known), undefined);
    assert.strictEqual(parseSetPropertyMessage(undefined, known), undefined);
  });

  test("parseSaveMessage accepts only a save with a well-formed structure tree", () => {
    const ok = { command: "save", structure: { children: [{ name: "A", children: [{ name: "B" }] }] } };
    assert.ok(parseSaveMessage(ok));
    assert.strictEqual(parseSaveMessage({ command: "save" }), undefined);
    assert.strictEqual(parseSaveMessage({ command: "save", structure: { children: "x" } }), undefined);
    assert.strictEqual(parseSaveMessage({ command: "save", structure: { children: [{ name: 1 }] } }), undefined);
    assert.strictEqual(parseSaveMessage({ command: "nope", structure: { children: [] } }), undefined);
    assert.strictEqual(parseSaveMessage(null), undefined);
  });

  test("StructureView: primary key toggle uses an accessible button and decorative SVGs are hidden", () => {
    const html = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assert.ok(
      html.includes('<button type="button" class="icon ${iconClass}" data-action="toggle-key" aria-pressed="${item.isKey ? \'true\' : \'false\'}" aria-label="Toggle primary key for ${esc(item.name)}">'),
      "editable attribute rows must render toggle-key as a native button with aria-pressed and aria-label",
    );
    assert.ok(
      html.includes('<span class="icon ${iconClass}" aria-hidden="true">${iconHtml}</span>'),
      "level and read-only rows must render a non-interactive decorative span",
    );
    assert.ok(!html.includes('<span class="icon ${iconClass}" data-action="toggle-key">'), "toggle-key must not be rendered on a span");
    const svgTags = html.match(/<svg\b[^>]*>/g) ?? [];
    assert.ok(svgTags.length >= 3, "expected key, attr, and level inline SVGs");
    for (const svg of svgTags) {
      assert.ok(svg.includes('aria-hidden="true"'), `inline SVG must have aria-hidden="true": ${svg}`);
    }
  });

  test("StructureView: focus-visible outlines, 24px target sizing, accessible delete button, and valid readonly spacing", () => {
    const html = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assert.ok(html.includes(".type-input:focus-visible"), "expected :focus-visible rule for .type-input");
    assert.ok(html.includes("select.nullable-select:focus-visible"), "expected :focus-visible rule for select.nullable-select");
    assert.ok(html.includes(".btn-del:focus-visible"), "expected :focus-visible rule for .btn-del");
    assert.ok(html.includes("button.icon:focus-visible"), "expected :focus-visible rule for button.icon");
    assert.ok(html.includes(".toolbar button:focus-visible"), "expected :focus-visible rule for .toolbar button");
    assert.ok(html.includes("outline: 2px solid var(--vscode-focusBorder)"), "expected focus ring using --vscode-focusBorder");
    assert.ok(html.includes("outline-offset: -2px"), "expected inset outline-offset inside table cells");
    assert.ok(/\.btn-del:focus-visible\s*\{[^}]*opacity:\s*1/.test(html), ".btn-del:focus-visible must set opacity: 1");
    assert.ok(/button\.icon\s*\{[^}]*min-width:\s*24px[^}]*min-height:\s*24px/.test(html), "button.icon must enforce 24x24px minimum size");
    assert.ok(/\.btn-del\s*\{[^}]*min-width:\s*24px[^}]*min-height:\s*24px/.test(html), ".btn-del must enforce 24x24px minimum size");
    assert.ok(
      /\[contenteditable="true"\]\s*\{[^}]*min-height:\s*24px[^}]*min-width:\s*24px/.test(html),
      "[contenteditable=\"true\"] must enforce 24x24px minimum target size",
    );
    assert.ok(
      !/<td\b[^>]*\b(contenteditable|role="textbox"|data-field=)/.test(html),
      "StructureView must not place contenteditable, role=\"textbox\", or data-field directly on <td>",
    );
    assert.ok(/\.actions-cell\s*\{[^}]*width:\s*36px/.test(html), ".actions-cell must be widened to 36px");
    assert.ok(
      html.includes('<button type="button" class="btn-del" data-action="delete-row" aria-label="Delete ${esc(item.name)}"><span aria-hidden="true">×</span></button>'),
      "delete button must have type=button, aria-label, and aria-hidden glyph",
    );
    assert.ok(
      html.includes('isReadOnly || item.isLevel ? " readonly" : ""') &&
        html.includes('data-field="type"${typeDisabled}'),
      "readonly attribute must be separated from data-field=\"type\" by a space",
    );
    assert.ok(!html.includes("typereadonly"), "must not emit invalid data-field=\"typereadonly\"");
  });

  test("StructureView: preserves and restores keyboard focus across re-renders", () => {
    const html = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assert.ok(html.includes("function renderStructure(focusTarget)"), "renderStructure must accept an optional focusTarget");
    assert.ok(html.includes("contentEl.contains(active)"), "active focus capture must be scoped to #content");
    assert.ok(html.includes("renderStructure({ rowId: id, action: 'toggle-key' })"), "toggleKey must restore focus to toggle-key button");
    assert.ok(html.includes("renderStructure({ rowId: newRowId, field: 'name' })"), "addRow must focus the new row's name field");
    assert.ok(
      html.includes("elementId: 'btn-add-attr'") && html.includes("action: 'delete-row'"),
      "deleteRow must restore focus to adjacent delete button or #btn-add-attr",
    );
    assert.strictEqual(directive(html, "script-src"), `script-src 'nonce-${NONCE}'`);
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), "focus restoration must not introduce inline event handlers");
  });
});
