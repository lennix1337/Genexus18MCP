import * as crypto from "crypto";
import { escapeHtml } from "./htmlEscape";

/** Per-render CSP nonce for the webview's own inline <script>. */
export function createNonce(): string {
  return crypto.randomBytes(16).toString("base64");
}

/**
 * CSP for webviews that carry one nonce'd inline script and inline styles.
 * Scripts need the nonce, so inline event-handler attributes (onclick=...) are
 * blocked: wire handlers with addEventListener inside the nonce'd script.
 */
export function scriptNonceCsp(cspSource: string, nonce: string): string {
  return `default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
}

/** A static, script-less page (loading/error) with the given text, HTML-escaped. */
export function messagePage(text: unknown): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
</head>
<body><h1>${escapeHtml(text)}</h1></body>
</html>`;
}

export interface AccessibleButtonOptions {
  /** Visible button text (HTML-escaped). */
  label: unknown;
  /** Optional accessible name exposed via aria-label (HTML-escaped). */
  ariaLabel?: unknown;
  /** Optional CSS class list. */
  className?: string;
  /** Optional DOM id. */
  id?: string;
  /** HTML button type (defaults to "button"). */
  type?: "button" | "submit" | "reset";
  /** Optional data-* attributes (keys without the "data-" prefix). */
  dataAttributes?: Record<string, string | number>;
  /** Optional inline style attribute. */
  style?: string;
  /** When true, wraps the visible label in <span aria-hidden="true"> (e.g. for decorative glyphs like "×"). */
  decorativeText?: boolean;
}

/**
 * Shared accessibility CSS primitives for Nexus IDE webviews:
 * - `.sr-only` visually hidden helper for programmatic labels
 * - WCAG 2.2 SC 2.5.8 minimum 24x24px target sizes for form controls and buttons
 */
export function accessibleControlsCss(): string {
  return `
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    input, select, button {
      min-height: 24px;
      box-sizing: border-box;
    }
    .btn-icon, .btn-del {
      min-width: 24px;
      min-height: 24px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
  `;
}

/** Returns an HTML-escaped `aria-label="..."` attribute string. */
export function ariaLabelAttr(label: unknown): string {
  return `aria-label="${escapeHtml(label)}"`;
}

/** Returns a visually hidden `<label for="..." class="sr-only">...</label>` element. */
export function visuallyHiddenLabel(forId: string, text: unknown): string {
  return `<label for="${escapeHtml(forId)}" class="sr-only">${escapeHtml(text)}</label>`;
}

/**
 * Renders an accessible `<button>` element with HTML-escaped text and attributes.
 * Never emits inline event handlers (compatible with strict script-src nonce CSP).
 */
export function accessibleButton(options: AccessibleButtonOptions): string {
  const attrs: string[] = [`type="${escapeHtml(options.type ?? "button")}"`];
  if (options.id) {
    attrs.push(`id="${escapeHtml(options.id)}"`);
  }
  if (options.className) {
    attrs.push(`class="${escapeHtml(options.className)}"`);
  }
  if (options.ariaLabel !== undefined) {
    attrs.push(ariaLabelAttr(options.ariaLabel));
  }
  if (options.dataAttributes) {
    for (const [key, value] of Object.entries(options.dataAttributes)) {
      const safeKey = key.replace(/[^a-zA-Z0-9-]/g, "");
      if (safeKey) {
        attrs.push(`data-${safeKey}="${escapeHtml(value)}"`);
      }
    }
  }
  if (options.style) {
    attrs.push(`style="${escapeHtml(options.style)}"`);
  }
  const inner = options.decorativeText
    ? `<span aria-hidden="true">${escapeHtml(options.label)}</span>`
    : escapeHtml(options.label);
  return `<button ${attrs.join(" ")}>${inner}</button>`;
}

/**
 * Reusable client-side DOM & markup helper snippet to embed inside a webview's
 * nonce-protected `<script nonce="...">` block. Defines `gxA11y` with escaping,
 * contextual `aria-label` builders, editable cell attribute helpers, unique
 * control ID generation, and labeled property row DOM construction.
 */
export function webviewA11yClientScript(): string {
  return `
    const gxA11y = (() => {
      function esc(v) {
        return String(v == null ? '' : v)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }
      function ariaLabelAttr(label) {
        return 'aria-label="' + esc(label) + '"';
      }
      function editableCellAttrs(isEditable, label) {
        if (!isEditable) return '';
        return 'contenteditable="true" role="textbox" ' + ariaLabelAttr(label);
      }
      function createControlId(prefix, name, index) {
        const slug = String(name == null ? '' : name)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'field';
        return String(prefix) + '-' + String(index) + '-' + slug;
      }
      function createLabeledPropertyRow(id, labelText, control) {
        const row = document.createElement('div');
        row.className = 'prop-row';
        const label = document.createElement('label');
        label.className = 'prop-name';
        label.htmlFor = id;
        label.textContent = String(labelText == null ? '' : labelText);
        control.id = id;
        const valContainer = document.createElement('div');
        valContainer.className = 'prop-value';
        valContainer.appendChild(control);
        row.appendChild(label);
        row.appendChild(valContainer);
        return row;
      }
      return { esc, ariaLabelAttr, editableCellAttrs, createControlId, createLabeledPropertyRow };
    })();
  `;
}
