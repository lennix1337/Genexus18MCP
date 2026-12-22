import * as assert from "assert";
import * as vm from "vm";
import {
  accessibleButton,
  accessibleControlsCss,
  ariaLabelAttr,
  visuallyHiddenLabel,
  webviewA11yClientScript,
} from "../../utils/webviewHtml";
import { HistoryView } from "../../webviews/HistoryView";
import { PropertiesView } from "../../webviews/PropertiesView";
import { StructureView } from "../../webviews/StructureView";

const CSP_SOURCE = "vscode-webview://test";
const NONCE = "A11YNONCE456==";
const XSS_PAYLOAD = `"><img src=x onerror=alert(1)>'&`;

interface MockElement {
  tagName: string;
  className: string;
  id: string;
  htmlFor: string;
  textContent: string;
  children: MockElement[];
  appendChild(child: MockElement): MockElement;
}

function createMockDocument() {
  return {
    createElement(tag: string): MockElement {
      const el: MockElement = {
        tagName: tag.toUpperCase(),
        className: "",
        id: "",
        htmlFor: "",
        textContent: "",
        children: [],
        appendChild(child: MockElement) {
          this.children.push(child);
          return child;
        },
      };
      return el;
    },
  };
}

suite("Webviews - shared accessibility helpers and markup", () => {
  test("accessibleControlsCss emits .sr-only and 24px minimum target sizes", () => {
    const css = accessibleControlsCss();
    assert.ok(css.includes(".sr-only"), "expected .sr-only rule");
    assert.ok(/min-height:\s*24px/.test(css), "expected min-height: 24px rule");
    assert.ok(/min-width:\s*24px/.test(css), "expected min-width: 24px rule for icon buttons");
    assert.ok(
      /\[contenteditable="true"\]\s*\{[^}]*min-height:\s*24px[^}]*min-width:\s*24px[^}]*box-sizing:\s*border-box/.test(css),
      "expected [contenteditable=\"true\"] to enforce 24x24px minimum target size with border-box sizing",
    );
  });

  test("ariaLabelAttr escapes HTML and attribute-breakout characters", () => {
    const attr = ariaLabelAttr(XSS_PAYLOAD);
    assert.strictEqual(
      attr,
      `aria-label="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&#39;&amp;"`,
    );
  });

  test("visuallyHiddenLabel binds escaped for attribute and label text", () => {
    const html = visuallyHiddenLabel("filter-input", `Filter <items> & "levels"`);
    assert.strictEqual(
      html,
      `<label for="filter-input" class="sr-only">Filter &lt;items&gt; &amp; &quot;levels&quot;</label>`,
    );
  });

  test("accessibleButton escapes attributes and supports decorativeText", () => {
    const btn = accessibleButton({
      label: "×",
      ariaLabel: `Delete ${XSS_PAYLOAD}`,
      className: "btn-del",
      dataAttributes: { action: "delete-row", "row_id": "1" },
      decorativeText: true,
    });
    assert.ok(btn.startsWith(`<button type="button" class="btn-del"`));
    assert.ok(btn.includes(`aria-label="Delete &quot;&gt;&lt;img src=x onerror=alert(1)&gt;&#39;&amp;"`));
    assert.ok(btn.includes(`data-action="delete-row"`));
    assert.ok(btn.includes(`<span aria-hidden="true">×</span>`));
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(btn), "button must not emit inline event handlers");
  });

  test("webviewA11yClientScript executes cleanly and exposes safe DOM/markup helpers", () => {
    const mockDoc = createMockDocument();
    const sandbox = { document: mockDoc, result: undefined as any };
    vm.runInNewContext(`${webviewA11yClientScript()}\nresult = gxA11y;`, sandbox);
    const a11y = sandbox.result;

    assert.strictEqual(a11y.esc(`<a "b" 'c' &>`), `&lt;a &quot;b&quot; &#39;c&#39; &amp;&gt;`);
    assert.strictEqual(
      a11y.ariaLabelAttr(`Type for "Customer<Id>"`),
      `aria-label="Type for &quot;Customer&lt;Id&gt;&quot;"`,
    );
    assert.strictEqual(
      a11y.editableCellAttrs(true, `Name for "Attr"`),
      `contenteditable="true" role="textbox" aria-label="Name for &quot;Attr&quot;"`,
    );
    assert.strictEqual(a11y.editableCellAttrs(false, "Name for Attr"), "");

    const id0 = a11y.createControlId("prop", "Control:Name", 0);
    const id1 = a11y.createControlId("prop", "Control:Name", 1);
    assert.strictEqual(id0, "prop-0-control-name");
    assert.strictEqual(id1, "prop-1-control-name");
    assert.notStrictEqual(id0, id1);

    const input = mockDoc.createElement("input");
    const row = a11y.createLabeledPropertyRow(id0, "Caption", input);
    assert.strictEqual(row.className, "prop-row");
    assert.strictEqual(row.children.length, 2);
    const label = row.children[0];
    const valContainer = row.children[1];
    assert.strictEqual(label.tagName, "LABEL");
    assert.strictEqual(label.className, "prop-name");
    assert.strictEqual(label.htmlFor, id0);
    assert.strictEqual(label.textContent, "Caption");
    assert.strictEqual(input.id, id0);
    assert.strictEqual(valContainer.children[0], input);
  });

  test("PropertiesView uses shared CSS and labeled property row helpers", () => {
    const html = PropertiesView.getHtml("Customer", "Caption", CSP_SOURCE, NONCE);
    assert.ok(html.includes(".sr-only"));
    assert.ok(/min-height:\s*24px/.test(html));
    assert.ok(html.includes("gxA11y.createControlId"));
    assert.ok(html.includes("gxA11y.createLabeledPropertyRow"));
    assert.ok(!html.includes(`name.className = 'prop-name'`));
  });

  test("StructureView binds hidden label to #filter-input and wires accessible controls", () => {
    const html = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assert.ok(html.includes(".sr-only"));
    assert.ok(/min-height:\s*24px/.test(html));
    assert.ok(/min-width:\s*24px/.test(html));
    assert.ok(
      html.includes(`<label for="filter-input" class="sr-only">Filter structure items</label>`),
      "expected visually hidden label bound to #filter-input",
    );
    assert.ok(html.includes(`gxA11y.editableCellAttrs(!isReadOnly, 'Name for ' + itemLabel)`));
    assert.ok(html.includes(`gxA11y.editableCellAttrs(descEditable, 'Description for ' + itemLabel)`));
    assert.ok(html.includes(`gxA11y.editableCellAttrs(formulaEditable, 'Formula for ' + itemLabel)`));
    assert.ok(
      html.includes(`<td><span class="editable" data-field="description"' + (descEditableAttrs ? ' ' + descEditableAttrs : '') + '>'`),
      "Description cell must wrap an inner editable span inside a plain <td>",
    );
    assert.ok(
      html.includes(`<td><span class="editable formula-text" data-field="formula"' + (formulaEditableAttrs ? ' ' + formulaEditableAttrs : '') + '>'`),
      "Formula cell must wrap an inner editable span inside a plain <td>",
    );
    assert.ok(
      !/<td\b[^>]*\b(contenteditable|role="textbox"|data-field=)/.test(html),
      "StructureView must never place contenteditable, role=\"textbox\", or data-field directly on <td>",
    );
    assert.ok(
      /\.editable\s*\{[^}]*display:\s*block[^}]*min-width:\s*24px[^}]*min-height:\s*24px/.test(html),
      "StructureView .editable spans must use block layout with 24x24px minimum target sizing",
    );
    assert.ok(
      /\.item-name-cell\s+\.editable\s*\{[^}]*flex:\s*1\s+1\s+auto/.test(html),
      "StructureView .item-name-cell .editable must expand with flex: 1 1 auto",
    );
    assert.ok(html.includes(`gxA11y.ariaLabelAttr('Type for ' + itemLabel)`));
    assert.ok(html.includes(`gxA11y.ariaLabelAttr('Nullable for ' + itemLabel)`));
    assert.ok(html.includes(`aria-label="Delete \${esc(item.name)}"`));
    assert.ok(html.includes(`<span aria-hidden="true">×</span>`));
    assert.ok(
      /\.table-container\s*\{[^}]*--nexus-scroll-padding-top:\s*40px/.test(html),
      "expected fallback --nexus-scroll-padding-top on .table-container",
    );
    assert.ok(
      html.includes("function syncStickyHeaderOffset()"),
      "expected syncStickyHeaderOffset helper in StructureView script",
    );
    assert.ok(
      html.includes("contentEl.querySelector('thead')") &&
        html.includes("thead.getBoundingClientRect().height") &&
        html.includes("new ResizeObserver(") &&
        html.includes("stickyHeaderObserver.observe(thead)"),
      "expected StructureView to measure and observe thead height",
    );
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), "StructureView must not emit inline handlers");
  });

  test("HistoryView renders revision-specific escaped aria-label on each diff button", () => {
    const rows = HistoryView.renderRows([
      { version: 12, date: "2026-12-01", user: "alice", comment: "Initial" },
      { Id: `13${XSS_PAYLOAD}`, Date: "2026-12-02", User: "bob", Comment: "Fix" },
    ]);
    assert.ok(
      rows.includes(`aria-label="Comparar (Diff) revisao #12"`),
      "expected revision #12 aria-label",
    );
    assert.ok(
      rows.includes(
        `aria-label="Comparar (Diff) revisao #13&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&#39;&amp;"`,
      ),
      "expected escaped revision identifier in aria-label",
    );
    assert.ok(!rows.includes("<img src=x"), "revision payload must not inject markup");

    const html = HistoryView.getHtml("Customer", rows, CSP_SOURCE, NONCE);
    assert.ok(/min-height:\s*24px/.test(html));
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), "HistoryView must not emit inline handlers");
  });
});
