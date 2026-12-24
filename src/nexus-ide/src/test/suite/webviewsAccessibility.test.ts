import * as assert from "assert";
import * as vm from "vm";
import * as vscode from "vscode";
import {
  accessibleButton,
  accessibleControlsCss,
  ariaLabelAttr,
  retryableErrorPage,
  visuallyHiddenLabel,
  webviewA11yClientScript,
  webviewBaseStyles,
} from "../../utils/webviewHtml";
import { DiagramView } from "../../webviews/DiagramView";
import { HistoryView } from "../../webviews/HistoryView";
import { LayoutView } from "../../webviews/LayoutView";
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
      a11y.srOnlySpan("Primary key attribute, depth 1: "),
      `<span class="sr-only">Primary key attribute, depth 1: </span>`,
    );
    assert.strictEqual(
      a11y.srOnlySpan(`<a "b" 'c' &>`),
      `<span class="sr-only">&lt;a &quot;b&quot; &#39;c&#39; &amp;&gt;</span>`,
    );
    assert.strictEqual(a11y.srOnlySpan(null), `<span class="sr-only"></span>`);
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

  test("StructureView renders visually hidden key, type, and depth semantics and hides indent spacers", () => {
    const renderStructureHtml = (isReadOnly: boolean, structure: unknown, filterValue?: string): string => {
      const html = StructureView.getHtml("Invoice", isReadOnly, CSP_SOURCE, NONCE);
      const scriptMatch = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(html);
      assert.ok(scriptMatch, "expected inline script in StructureView HTML");

      const listenersById = new Map<string, Map<string, Array<(e: any) => void>>>();
      const elementsById = new Map<string, Record<string, any>>();
      const makeEl = (id: string) => {
        const elListeners = new Map<string, Array<(e: any) => void>>();
        listenersById.set(id, elListeners);
        const el: Record<string, any> = {
          id,
          innerHTML: "",
          textContent: "",
          className: "",
          value: "",
          hidden: false,
          style: { setProperty() {}, removeProperty() {} },
          classList: { toggle() {}, add() {}, remove() {} },
          contains: () => false,
          querySelector: () => null,
          querySelectorAll: () => [],
          focus() {},
          addEventListener(type: string, fn: (e: any) => void) {
            const list = elListeners.get(type) ?? [];
            list.push(fn);
            elListeners.set(type, list);
          },
        };
        elementsById.set(id, el);
        return el;
      };

      const contentEl = makeEl("content");
      const filterInput = makeEl("filter-input");
      for (const id of [
        "status",
        "webview-live-status",
        "webview-live-alert",
        "delete-confirm-banner",
        "delete-confirm-message",
        "btn-confirm-delete",
        "btn-cancel-delete",
        "undo-banner",
        "undo-banner-message",
        "btn-undo-delete",
        "btn-dismiss-undo",
        "save-error-banner",
        "save-error-message",
        "btn-retry-save",
        "btn-dismiss-error",
      ]) {
        makeEl(id);
      }
      if (!isReadOnly) {
        makeEl("btn-add-attr");
        makeEl("btn-add-level");
        makeEl("btn-save");
      }

      const tableContainer = makeEl("table-container");
      const windowListeners = new Map<string, Array<(e: any) => void>>();
      const win = {
        addEventListener(type: string, fn: (e: any) => void) {
          const list = windowListeners.get(type) ?? [];
          list.push(fn);
          windowListeners.set(type, list);
        },
      };
      const doc = {
        activeElement: null,
        getElementById: (id: string) => elementsById.get(id) ?? null,
        querySelector: (selector: string) => (selector === ".table-container" ? tableContainer : null),
        addEventListener() {},
      };

      vm.runInNewContext(scriptMatch[1], {
        window: win,
        document: doc,
        console,
        setTimeout,
        acquireVsCodeApi: () => ({ postMessage() {} }),
      });

      for (const fn of windowListeners.get("message") ?? []) {
        fn({ data: { type: "update", structure } });
      }
      if (filterValue !== undefined) {
        filterInput.value = filterValue;
        for (const fn of listenersById.get("filter-input")?.get("input") ?? []) {
          fn({ target: filterInput });
        }
      }
      return String(contentEl.innerHTML);
    };

    const sampleStructure = {
      children: [
        { name: "InvoiceId", type: "Numeric(8)", isKey: true, isLevel: false },
        { name: "InvoiceDate", type: "Date", isKey: false, isLevel: false },
        {
          name: "Lines",
          isLevel: true,
          children: [
            { name: "LineId", type: "Numeric(4)", isKey: true, isLevel: false },
            { name: "LineAmount", type: "Numeric(10.2)", isKey: false, isLevel: false },
          ],
        },
      ],
    };

    const readOnlyRows = renderStructureHtml(true, sampleStructure);
    assert.ok(
      readOnlyRows.includes(
        `<span class="sr-only">Primary key attribute, depth 1: </span><span class="editable" data-field="name">InvoiceId</span>`,
      ),
      "read-only primary key attribute must announce key status and depth outside [data-field=\"name\"]",
    );
    assert.ok(
      readOnlyRows.includes(
        `<span class="sr-only">Attribute, depth 1: </span><span class="editable" data-field="name">InvoiceDate</span>`,
      ),
      "read-only non-key attribute must announce attribute type and depth",
    );
    assert.ok(
      readOnlyRows.includes(
        `<span class="sr-only">Level, depth 1: </span><span class="editable" data-field="name">Lines</span>`,
      ),
      "level row must announce level type and depth",
    );
    assert.ok(
      readOnlyRows.includes(
        `<td class="item-name-cell"><span class="indent" aria-hidden="true"></span><span class="icon key-icon" aria-hidden="true">`,
      ),
      "nested read-only key row must hide indent spacer and decorative key icon",
    );
    assert.ok(
      readOnlyRows.includes(
        `<span class="sr-only">Primary key attribute, depth 2: </span><span class="editable" data-field="name">LineId</span>`,
      ),
      "nested read-only primary key attribute must announce depth 2",
    );
    assert.ok(
      readOnlyRows.includes(
        `<span class="sr-only">Attribute, depth 2: </span><span class="editable" data-field="name">LineAmount</span>`,
      ),
      "nested read-only attribute must announce depth 2",
    );
    assert.ok(
      !readOnlyRows.includes(`<span class="indent"></span>`),
      "indent spacers must always carry aria-hidden=\"true\"",
    );

    const filteredReadOnlyRows = renderStructureHtml(true, sampleStructure, "LineId");
    assert.ok(
      !filteredReadOnlyRows.includes(`>Lines<`),
      "parent level should be filtered out when only child matches",
    );
    assert.ok(
      filteredReadOnlyRows.includes(
        `<span class="sr-only">Primary key attribute, depth 2: </span><span class="editable" data-field="name">LineId</span>`,
      ),
      "filtered child row must preserve true hierarchy depth",
    );

    const editableRows = renderStructureHtml(false, sampleStructure);
    assert.ok(
      !editableRows.includes("Primary key attribute"),
      "editable rows must omit Primary key from .sr-only because toggle-key button exposes aria-pressed",
    );
    assert.ok(
      editableRows.includes(
        `aria-pressed="true" aria-label="Toggle primary key for InvoiceId"`,
      ),
      "editable primary key row must expose aria-pressed=\"true\" on toggle-key button",
    );
    assert.ok(
      editableRows.includes(
        `<span class="sr-only">Attribute, depth 1: </span><span class="editable" data-field="name" contenteditable="true" role="textbox" aria-label="Name for InvoiceId">InvoiceId</span>`,
      ),
      "editable attribute must place .sr-only sibling before [data-field=\"name\"]",
    );
    assert.ok(
      editableRows.includes(
        `<span class="sr-only">Level, depth 1: </span><span class="editable" data-field="name" contenteditable="true" role="textbox" aria-label="Name for Lines">Lines</span>`,
      ),
      "editable level row must announce level type and depth",
    );
    assert.ok(
      editableRows.includes(
        `<span class="indent" aria-hidden="true"></span><button type="button" class="icon key-icon" data-action="toggle-key" aria-pressed="true" aria-label="Toggle primary key for LineId">`,
      ) &&
        editableRows.includes(
          `<span class="sr-only">Attribute, depth 2: </span><span class="editable" data-field="name" contenteditable="true" role="textbox" aria-label="Name for LineId">LineId</span>`,
        ),
      "nested editable key attribute must hide indent spacer and announce depth 2",
    );
    assert.ok(
      !editableRows.includes(`<span class="indent"></span>`),
      "editable indent spacers must always carry aria-hidden=\"true\"",
    );
  });

  test("HistoryView renders revision-specific escaped aria-label on each diff button", () => {
    const rows = HistoryView.renderRows([
      { version: 12, date: "2026-12-01", user: "alice", comment: "Initial" },
      { Id: `13${XSS_PAYLOAD}`, Date: "2026-12-02", User: "bob", Comment: "Fix" },
    ]);
    assert.ok(
      rows.includes(`aria-label="Compare (Diff) revision #12"`),
      "expected revision #12 aria-label",
    );
    assert.ok(
      rows.includes(
        `aria-label="Compare (Diff) revision #13&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&#39;&amp;"`,
      ),
      "expected escaped revision identifier in aria-label",
    );
    assert.ok(!rows.includes("<img src=x"), "revision payload must not inject markup");

    const html = HistoryView.getHtml("Customer", rows, CSP_SOURCE, NONCE);
    assert.ok(/min-height:\s*24px/.test(html));
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), "HistoryView must not emit inline handlers");
  });

  test("webviewBaseStyles defines --nexus-status-warning and light-theme color-mix contrast overrides", () => {
    const css = webviewBaseStyles();
    assert.ok(
      css.includes("--nexus-status-warning: var(--vscode-editorWarning-foreground, var(--vscode-editor-foreground));"),
      "expected :root to define --nexus-status-warning",
    );

    const lightBlock = /body\.vscode-light:not\(\.vscode-high-contrast-light\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    assert.ok(lightBlock.length > 0, "expected body.vscode-light:not(.vscode-high-contrast-light) override block");
    assert.ok(
      lightBlock.includes(
        "--nexus-status-success: color-mix(in srgb, var(--vscode-testing-iconPassed, var(--vscode-editor-foreground)) 35%, var(--vscode-editor-foreground));",
      ),
      "expected light-theme --nexus-status-success color-mix override",
    );
    assert.ok(
      lightBlock.includes(
        "--nexus-status-error: color-mix(in srgb, var(--vscode-errorForeground) 50%, var(--vscode-editor-foreground));",
      ),
      "expected light-theme --nexus-status-error color-mix override",
    );
    assert.ok(
      lightBlock.includes(
        "--nexus-status-warning: color-mix(in srgb, var(--vscode-editorWarning-foreground, var(--vscode-editor-foreground)) 50%, var(--vscode-editor-foreground));",
      ),
      "expected light-theme --nexus-status-warning color-mix override",
    );
    assert.ok(
      lightBlock.includes(
        "--nexus-muted-fg: color-mix(in srgb, var(--vscode-descriptionForeground, var(--vscode-editor-foreground)) 75%, var(--vscode-editor-foreground));",
      ),
      "expected light-theme --nexus-muted-fg color-mix override",
    );
  });

  test("webviewBaseStyles light-theme status tokens meet WCAG 2.2 SC 1.4.3 (>= 4.5:1) in Light Modern and Light+", () => {
    type Rgb = [number, number, number];

    const parseHexRgb = (hex: string): Rgb => {
      const clean = hex.replace(/^#/, "");
      return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16),
      ];
    };

    const parseHexRgba = (hex: string): [number, number, number, number] => {
      const clean = hex.replace(/^#/, "");
      const [r, g, b] = parseHexRgb(clean);
      const a = clean.length === 8 ? parseInt(clean.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    };

    const mixSrgb = (fgHex: string, fgPercent: number, baseHex: string): Rgb => {
      const fg = parseHexRgb(fgHex);
      const base = parseHexRgb(baseHex);
      const weight = fgPercent / 100;
      const remainder = 1 - weight;
      return [
        fg[0] * weight + base[0] * remainder,
        fg[1] * weight + base[1] * remainder,
        fg[2] * weight + base[2] * remainder,
      ];
    };

    const compositeOver = (overlayHex: string, background: Rgb): Rgb => {
      const [r, g, b, alpha] = parseHexRgba(overlayHex);
      const invAlpha = 1 - alpha;
      return [
        r * alpha + background[0] * invAlpha,
        g * alpha + background[1] * invAlpha,
        b * alpha + background[2] * invAlpha,
      ];
    };

    const relativeLuminance = ([r, g, b]: Rgb): number => {
      const toLinear = (channel: number): number => {
        const srgb = channel / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    };

    const contrastRatio = (fg: Rgb, bg: Rgb): number => {
      const l1 = relativeLuminance(fg);
      const l2 = relativeLuminance(bg);
      const lighter = Math.max(l1, l2);
      const darker = Math.min(l1, l2);
      return (lighter + 0.05) / (darker + 0.05);
    };

    const css = webviewBaseStyles();
    const lightBlock = /body\.vscode-light:not\(\.vscode-high-contrast-light\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    assert.ok(lightBlock.length > 0, "expected body.vscode-light:not(.vscode-high-contrast-light) override block");

    const parseMixWeight = (tokenName: string): number => {
      const escaped = tokenName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(
        `${escaped}:\\s*color-mix\\(in srgb,\\s*var\\([^;]+?\\)\\s+(\\d+(?:\\.\\d+)?)%,\\s*var\\(--vscode-editor-foreground\\)\\);`,
      ).exec(lightBlock);
      assert.ok(match, `expected ${tokenName} color-mix(in srgb, ...) rule in light-theme block`);
      return Number(match[1]);
    };

    const successWeight = parseMixWeight("--nexus-status-success");
    const errorWeight = parseMixWeight("--nexus-status-error");

    const themes = [
      {
        name: "VS Code Light Modern",
        editorFg: "#3B3B3B",
        testingIconPassed: "#73C991",
        errorFg: "#F85149",
        bg: "#FFFFFF",
        surface: "#F8F8F8",
        hoverBg: "#F2F2F2",
        toolbarHoverBg: "#B8B8B850",
      },
      {
        name: "VS Code Light+",
        editorFg: "#000000",
        testingIconPassed: "#73C991",
        errorFg: "#A1260D",
        bg: "#FFFFFF",
        surface: "#F3F3F3",
        hoverBg: "#E8E8E8",
        toolbarHoverBg: "#B8B8B850",
      },
    ];

    const MIN_CONTRAST = 4.5;

    for (const theme of themes) {
      const bgRgb = parseHexRgb(theme.bg);
      const surfaceRgb = parseHexRgb(theme.surface);
      const hoverBgRgb = parseHexRgb(theme.hoverBg);
      const toolbarOverBg = compositeOver(theme.toolbarHoverBg, bgRgb);
      const toolbarOverHover = compositeOver(theme.toolbarHoverBg, hoverBgRgb);

      const successFg = mixSrgb(theme.testingIconPassed, successWeight, theme.editorFg);
      const errorFg = mixSrgb(theme.errorFg, errorWeight, theme.editorFg);

      const successSurfaces: Array<[string, Rgb]> = [
        ["--nexus-bg", bgRgb],
        ["--nexus-surface", surfaceRgb],
        ["--nexus-hover-bg", hoverBgRgb],
        ["toolbar.hoverBackground over --nexus-bg", toolbarOverBg],
      ];

      for (const [surfaceName, surfaceColor] of successSurfaces) {
        const ratio = contrastRatio(successFg, surfaceColor);
        assert.ok(
          ratio >= MIN_CONTRAST,
          `${theme.name}: --nexus-status-success (${successWeight}%) on ${surfaceName} contrast ${ratio.toFixed(2)}:1 is below ${MIN_CONTRAST}:1`,
        );
      }

      const errorSurfaces: Array<[string, Rgb]> = [
        ["--nexus-bg", bgRgb],
        ["--nexus-surface", surfaceRgb],
        ["--nexus-hover-bg", hoverBgRgb],
        ["toolbar.hoverBackground over --nexus-bg", toolbarOverBg],
        ["toolbar.hoverBackground over tr:hover", toolbarOverHover],
      ];

      for (const [surfaceName, surfaceColor] of errorSurfaces) {
        const ratio = contrastRatio(errorFg, surfaceColor);
        assert.ok(
          ratio >= MIN_CONTRAST,
          `${theme.name}: --nexus-status-error (${errorWeight}%) on ${surfaceName} contrast ${ratio.toFixed(2)}:1 is below ${MIN_CONTRAST}:1`,
        );
      }
    }
  });

  test("StructureView styles #status.dirty with shared --nexus-status-warning token", () => {
    const html = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assert.ok(
      /#status\.dirty\s*\{[^}]*color:\s*var\(--nexus-status-warning\)/.test(html),
      "expected #status.dirty to reference var(--nexus-status-warning)",
    );
    assert.ok(
      !/#status\.dirty\s*\{[^}]*--vscode-editorWarning-foreground/.test(html),
      "#status.dirty must not reference --vscode-editorWarning-foreground directly",
    );
  });

  test("LayoutView includes webviewBaseStyles and styles .readonly-banner with shared tokens", () => {
    const panel = vscode.window.createWebviewPanel(
      "gxLayoutA11yTokensTest",
      "Layout Tokens Test",
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );
    try {
      const html = LayoutView.buildHtml(panel.webview, "<html><body>Preview</body></html>", "Customer");
      assert.ok(
        html.includes("body.vscode-light:not(.vscode-high-contrast-light)"),
        "expected LayoutView to include webviewBaseStyles() light-theme overrides",
      );
      const bannerRule = /\.readonly-banner\s*\{([^}]*)\}/.exec(html)?.[1] ?? "";
      assert.ok(bannerRule.length > 0, "expected .readonly-banner rule");
      assert.ok(bannerRule.includes("background: var(--nexus-surface);"), "expected .readonly-banner background to use --nexus-surface");
      assert.ok(bannerRule.includes("color: var(--nexus-muted-fg);"), "expected .readonly-banner color to use --nexus-muted-fg");
      assert.ok(bannerRule.includes("border-bottom: 1px solid var(--nexus-border);"), "expected .readonly-banner border to use --nexus-border");
    } finally {
      panel.dispose();
    }
  });

  test("Retry buttons satisfy WCAG 2.2 SC 2.5.3 Label in Name across webviews", () => {
    const assertRetryButtonLabelInName = (html: string, buttonId: string, expectedLabel: string, expectedAriaLabel?: string) => {
      const pattern = new RegExp(`<button\\b([^>]*\\bid="${buttonId}"[^>]*)>([\\s\\S]*?)<\\/button>`, "i");
      const match = pattern.exec(html);
      assert.ok(match, `expected button #${buttonId}`);
      const attrs = match[1];
      const visibleText = match[2].replace(/<[^>]+>/g, "").trim();
      assert.strictEqual(visibleText, expectedLabel, `unexpected visible text on #${buttonId}`);

      const ariaMatch = /\baria-label="([^"]*)"/i.exec(attrs);
      if (expectedAriaLabel === undefined) {
        assert.strictEqual(ariaMatch, null, `expected #${buttonId} to omit aria-label`);
      } else {
        assert.ok(ariaMatch, `expected aria-label on #${buttonId}`);
        assert.strictEqual(ariaMatch[1], expectedAriaLabel, `unexpected aria-label on #${buttonId}`);
        assert.ok(
          ariaMatch[1].toLowerCase().startsWith(visibleText.toLowerCase()),
          `aria-label "${ariaMatch[1]}" on #${buttonId} must start with visible label "${visibleText}"`,
        );
      }
    };

    const structureHtml = StructureView.getHtml("Customer", false, CSP_SOURCE, NONCE);
    assertRetryButtonLabelInName(structureHtml, "btn-retry-save", "Retry Save", "Retry Save for structure");

    const extensionUri = vscode.Uri.joinPath(vscode.Uri.file(__dirname), "..", "..", "..");
    const mockWebview = {
      cspSource: CSP_SOURCE,
      asWebviewUri: (uri: vscode.Uri) => uri,
    } as unknown as vscode.Webview;
    const diagramHtml = DiagramView.buildHtml(mockWebview, extensionUri, "graph TD; A-->B;", "Customer");
    assertRetryButtonLabelInName(diagramHtml, "btn-retry-render", "Retry Render", "Retry Render for diagram");

    const defaultErrorHtml = retryableErrorPage({
      message: "Load failed",
      cspSource: CSP_SOURCE,
      nonce: NONCE,
    });
    assertRetryButtonLabelInName(defaultErrorHtml, "btn-retry", "Retry", "Retry loading");

    const customErrorHtml = retryableErrorPage({
      lang: "pt-BR",
      message: "Erro ao carregar",
      retryLabel: "Tentar novamente",
      cspSource: CSP_SOURCE,
      nonce: NONCE,
    });
    assertRetryButtonLabelInName(customErrorHtml, "btn-retry", "Tentar novamente", undefined);
  });
});
