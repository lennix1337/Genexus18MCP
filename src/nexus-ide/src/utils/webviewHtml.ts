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

/**
 * Shared base stylesheet mapping semantic CSS custom properties to VS Code
 * `--vscode-*` theme tokens, including light-theme contrast overrides for
 * `body.vscode-light:not(.vscode-high-contrast-light)` and high-contrast
 * overrides for `body.vscode-high-contrast` and `body.vscode-high-contrast-light`.
 */
export function webviewBaseStyles(): string {
  return `
:root {
  --nexus-bg: var(--vscode-editor-background);
  --nexus-fg: var(--vscode-editor-foreground);
  --nexus-surface: var(--vscode-editorWidget-background, var(--vscode-sideBar-background, var(--vscode-editor-background)));
  --nexus-sidebar-bg: var(--vscode-sideBar-background, var(--vscode-editorWidget-background, var(--vscode-editor-background)));
  --nexus-hover-bg: var(--vscode-list-hoverBackground);
  --nexus-selection-bg: var(--vscode-list-activeSelectionBackground);
  --nexus-selection-fg: var(--vscode-list-activeSelectionForeground);
  --nexus-muted-fg: var(--vscode-descriptionForeground, var(--vscode-editor-foreground));
  --nexus-link-fg: var(--vscode-textLink-foreground, var(--vscode-editor-foreground));
  --nexus-border: var(--vscode-panel-border, var(--vscode-contrastBorder, var(--vscode-descriptionForeground)));
  --nexus-input-bg: var(--vscode-input-background, var(--vscode-editor-background));
  --nexus-input-fg: var(--vscode-input-foreground, var(--vscode-editor-foreground));
  --nexus-input-border: var(--vscode-input-border, var(--vscode-contrastBorder, var(--vscode-descriptionForeground)));
  --nexus-focus: var(--vscode-focusBorder);
  --nexus-btn-primary-bg: var(--vscode-button-background);
  --nexus-btn-primary-fg: var(--vscode-button-foreground);
  --nexus-btn-primary-hover-bg: var(--vscode-button-hoverBackground, var(--vscode-button-background));
  --nexus-btn-secondary-bg: var(--vscode-button-secondaryBackground);
  --nexus-btn-secondary-fg: var(--vscode-button-secondaryForeground);
  --nexus-btn-secondary-hover-bg: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-secondaryBackground));
  --nexus-badge-bg: var(--vscode-badge-background);
  --nexus-badge-fg: var(--vscode-badge-foreground);
  --nexus-status-error: var(--vscode-errorForeground);
  --nexus-status-success: var(--vscode-testing-iconPassed, var(--vscode-editor-foreground));
  --nexus-status-warning: var(--vscode-editorWarning-foreground, var(--vscode-editor-foreground));
  --nexus-icon-key: var(--vscode-symbolIcon-keyForeground, var(--vscode-editor-foreground));
  --nexus-icon-attr: var(--vscode-symbolIcon-fieldForeground, var(--vscode-textLink-foreground, var(--vscode-editor-foreground)));
  --nexus-icon-level: var(--vscode-symbolIcon-folderForeground, var(--vscode-editor-foreground));
}

body {
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size, 13px);
  background-color: var(--nexus-bg);
  color: var(--nexus-fg);
  margin: 0;
  padding: 0;
}

.nexus-muted {
  color: var(--nexus-muted-fg);
}

.nexus-error {
  color: var(--nexus-status-error);
}

.nexus-success {
  color: var(--nexus-status-success);
}

.nexus-badge {
  display: inline-block;
  background-color: var(--nexus-badge-bg);
  color: var(--nexus-badge-fg);
  border: 1px solid var(--nexus-border);
  padding: 2px 6px;
  border-radius: 10px;
  font-size: 11px;
  font-weight: 600;
}

.nexus-btn {
  background-color: var(--nexus-btn-secondary-bg);
  color: var(--nexus-btn-secondary-fg);
  border: 1px solid transparent;
  padding: 4px 10px;
  border-radius: 2px;
  cursor: pointer;
  font-family: inherit;
  font-size: 12px;
}

.nexus-btn:hover {
  background-color: var(--nexus-btn-secondary-hover-bg);
}

.nexus-btn-primary {
  background-color: var(--nexus-btn-primary-bg);
  color: var(--nexus-btn-primary-fg);
}

.nexus-btn-primary:hover {
  background-color: var(--nexus-btn-primary-hover-bg);
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
[contenteditable="true"]:focus-visible {
  outline: 1px solid var(--nexus-focus);
  outline-offset: 1px;
}

body.vscode-light:not(.vscode-high-contrast-light) {
  --nexus-status-success: color-mix(in srgb, var(--vscode-testing-iconPassed, var(--vscode-editor-foreground)) 35%, var(--vscode-editor-foreground));
  --nexus-status-error: color-mix(in srgb, var(--vscode-errorForeground) 50%, var(--vscode-editor-foreground));
  --nexus-status-warning: color-mix(in srgb, var(--vscode-editorWarning-foreground, var(--vscode-editor-foreground)) 50%, var(--vscode-editor-foreground));
  --nexus-muted-fg: color-mix(in srgb, var(--vscode-descriptionForeground, var(--vscode-editor-foreground)) 75%, var(--vscode-editor-foreground));
}

body.vscode-high-contrast,
body.vscode-high-contrast-light {
  --nexus-border: var(--vscode-contrastBorder);
  --nexus-input-border: var(--vscode-contrastBorder);
  --nexus-focus: var(--vscode-contrastActiveBorder, var(--vscode-focusBorder));
}

body.vscode-high-contrast button,
body.vscode-high-contrast .nexus-btn,
body.vscode-high-contrast .nexus-badge,
body.vscode-high-contrast input,
body.vscode-high-contrast select,
body.vscode-high-contrast-light button,
body.vscode-high-contrast-light .nexus-btn,
body.vscode-high-contrast-light .nexus-badge,
body.vscode-high-contrast-light input,
body.vscode-high-contrast-light select {
  border: 1px solid var(--vscode-contrastBorder);
}

body.vscode-high-contrast button:focus-visible,
body.vscode-high-contrast input:focus-visible,
body.vscode-high-contrast select:focus-visible,
body.vscode-high-contrast [contenteditable="true"]:focus-visible,
body.vscode-high-contrast-light button:focus-visible,
body.vscode-high-contrast-light input:focus-visible,
body.vscode-high-contrast-light select:focus-visible,
body.vscode-high-contrast-light [contenteditable="true"]:focus-visible {
  outline: 2px solid var(--vscode-contrastActiveBorder, var(--vscode-focusBorder));
  outline-offset: 1px;
}
`;
}

const SR_ONLY_CSS = `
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
`;

export interface WebviewShellOptions {
  /** BCP 47 language tag for <html lang="..."> (e.g. "en", "pt-BR"). */
  lang: string;
  /** Descriptive document <title> (HTML-escaped automatically). */
  title: string;
  /** Content-Security-Policy header value. */
  csp: string;
  /** Primary page HTML wrapped inside the <main> landmark. */
  bodyHtml: string;
  /** Optional CSS appended after the shared .sr-only utility inside <style>. */
  styles?: string;
  /** Optional CSP nonce applied to the <style> element. */
  styleNonce?: string;
  /** Optional extra <head> elements (e.g. vendored <script nonce="..." src="...">). */
  headExtra?: string;
  /** Optional top-level <header> markup rendered before <main>. */
  headerHtml?: string;
  /** Optional markup rendered between headerHtml and <main> (e.g. pre-mounted live regions). */
  bodyPrefix?: string;
  /** Optional id attribute for the <main> landmark. */
  mainId?: string;
  /** Optional class attribute for the <main> landmark. */
  mainClass?: string;
  /** Optional markup rendered after <main> and before scripts. */
  afterMainHtml?: string;
  /** Optional nonce-protected <script> block(s) rendered at the end of <body>. */
  scripts?: string;
}

/**
 * Renders a complete WCAG 2.2 Level A HTML shell with `<html lang>`, an
 * escaped `<title>`, a `<main>` landmark, and a shared `.sr-only` utility.
 */
export function renderWebviewShell(options: WebviewShellOptions): string {
  const safeLang = escapeHtml(options.lang);
  const safeTitle = escapeHtml(options.title);
  const safeCsp = options.csp.replace(/"/g, "&quot;");
  const styleNonceAttr = options.styleNonce
    ? ` nonce="${escapeHtml(options.styleNonce)}"`
    : "";

  const mainAttrs: string[] = [];
  if (options.mainId) {
    mainAttrs.push(`id="${escapeHtml(options.mainId)}"`);
  }
  if (options.mainClass) {
    mainAttrs.push(`class="${escapeHtml(options.mainClass)}"`);
  }
  const mainOpenTag = mainAttrs.length > 0 ? `<main ${mainAttrs.join(" ")}>` : "<main>";

  const styleContent = options.styles ? `${SR_ONLY_CSS}\n${options.styles}` : SR_ONLY_CSS;

  return `<!DOCTYPE html>
<html lang="${safeLang}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${safeCsp}">
  <title>${safeTitle}</title>
  ${options.headExtra ?? ""}
  <style${styleNonceAttr}>${styleContent}</style>
</head>
<body>
  ${options.headerHtml ?? ""}
  ${options.bodyPrefix ?? ""}
  ${mainOpenTag}
    ${options.bodyHtml}
  </main>
  ${options.afterMainHtml ?? ""}
  ${options.scripts ?? ""}
</body>
</html>`;
}

export interface MessagePageOptions {
  /** BCP 47 language tag for the message copy (defaults to "en"). */
  lang?: string;
  /** Descriptive document <title> (defaults to the message text). */
  title?: string;
}

/** A static, script-less page (loading/error) with the given text, HTML-escaped. */
export function messagePage(text: unknown, options: MessagePageOptions = {}): string {
  const textStr = String(text ?? "").trim();
  return renderWebviewShell({
    lang: options.lang ?? "en",
    title: options.title ?? (textStr || "Nexus IDE"),
    csp: "default-src 'none'; style-src 'unsafe-inline';",
    styles: `${webviewBaseStyles()}\nbody { padding: 16px; }`,
    bodyHtml: `<h1>${escapeHtml(text)}</h1>`,
  });
}

/**
 * Validates a retry message posted by a webview error state.
 * Only accepts an object with `{ command: "retry" }`.
 */
export function isRetryMessage(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  return (message as { command?: unknown }).command === "retry";
}

export interface RetryableErrorPageOptions {
  /** BCP 47 language tag (defaults to "en"). */
  lang?: string;
  /** Optional BCP 47 language tag for `#error-message` when its language differs from `lang`. */
  messageLang?: string;
  /** Heading text (defaults to "Error", HTML-escaped). */
  title?: unknown;
  /** Formatted error details shown to the user (HTML-escaped). */
  message: unknown;
  /** Visible text for the retry button (defaults to "Retry", HTML-escaped). */
  retryLabel?: unknown;
  /**
   * Accessible name for the retry button (HTML-escaped).
   * Defaults to "Retry loading" when `retryLabel` is omitted; omitted when a
   * custom `retryLabel` is provided without `retryAriaLabel` so the accessible
   * name matches the visible label (WCAG 2.2 SC 2.5.3).
   */
  retryAriaLabel?: unknown;
  /** Text and polite live-region announcement shown while retrying (defaults to "Retrying..."). */
  retryingLabel?: unknown;
  /** Webview CSP source (`panel.webview.cspSource`). */
  cspSource: string;
  /** Optional per-render CSP nonce (generated automatically if omitted). */
  nonce?: string;
}

/**
 * Renders a CSP-hardened, WCAG-compliant retryable error page for Nexus IDE
 * webviews. Announces the error assertively via ARIA live regions, focuses the
 * Retry button, and posts `{ command: "retry" }` on activation without inline
 * event-handler attributes.
 */
export function retryableErrorPage(options: RetryableErrorPageOptions): string {
  const nonce = options.nonce ?? createNonce();
  const docLang = (options.lang ?? "en").trim() || "en";
  const messageLang = options.messageLang?.trim();
  const messageLangAttr =
    messageLang && messageLang.toLowerCase() !== docLang.toLowerCase()
      ? ` lang="${escapeHtml(messageLang)}"`
      : "";
  const title = options.title ?? "Error";
  const titleStr = String(title).trim() || "Error";
  const hasCustomRetryLabel = options.retryLabel !== undefined;
  const retryLabel = options.retryLabel ?? "Retry";
  const retryAriaLabel =
    options.retryAriaLabel !== undefined
      ? options.retryAriaLabel
      : hasCustomRetryLabel
        ? undefined
        : "Retry loading";
  const retryingLabel = String(options.retryingLabel ?? "Retrying...").trim() || "Retrying...";
  const messageText = String(options.message ?? "Unknown error");
  const safeAnnounceJson = JSON.stringify(messageText).replace(/</g, "\\u003c");
  const safeRetryingJson = JSON.stringify(retryingLabel).replace(/</g, "\\u003c");
  const retryBtn = accessibleButton({
    id: "btn-retry",
    label: retryLabel,
    ariaLabel: retryAriaLabel,
    className: "nexus-btn nexus-btn-primary retry-btn",
  });

  return renderWebviewShell({
    lang: docLang,
    title: titleStr,
    csp: scriptNonceCsp(options.cspSource, nonce),
    styles: `
${flexShellCss()}
${webviewBaseStyles()}
${accessibleControlsCss()}
.error-main {
  padding: 20px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: flex-start;
}
.error-card {
  width: 100%;
  max-width: 640px;
  background-color: var(--nexus-surface);
  border: 1px solid var(--nexus-border);
  border-left: 3px solid var(--nexus-status-error);
  border-radius: 4px;
  padding: 16px;
}
.error-title {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
  color: var(--nexus-status-error);
  overflow-wrap: anywhere;
}
.error-message {
  margin: 0 0 16px;
  color: var(--nexus-fg);
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.retry-btn {
  min-width: 80px;
  min-height: 28px;
  padding: 4px 14px;
}
.retry-btn:disabled {
  cursor: wait;
}
`,
    bodyPrefix: liveRegionMarkup(),
    mainClass: "webview-main error-main",
    bodyHtml: `
  <section class="error-card" role="alert" aria-labelledby="error-title">
    <h1 id="error-title" class="error-title">${escapeHtml(title)}</h1>
    <p id="error-message" class="error-message"${messageLangAttr}>${escapeHtml(messageText)}</p>
    <div class="error-actions">
      ${retryBtn}
    </div>
  </section>
`,
    scripts: `<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  ${liveRegionScript()}
  const retryBtn = document.getElementById('btn-retry');
  const retryingText = ${safeRetryingJson};
  let retrying = false;

  announceLive(${safeAnnounceJson}, 'assertive');

  if (retryBtn) {
    retryBtn.focus();
    retryBtn.addEventListener('click', function () {
      if (retrying) return;
      retrying = true;
      retryBtn.disabled = true;
      retryBtn.setAttribute('aria-busy', 'true');
      retryBtn.textContent = retryingText;
      announceLive(retryingText, 'polite');
      vscode.postMessage({ command: 'retry' });
    });
  }
})();
</script>`,
  });
}

/**
 * Shared flex-column shell CSS for Nexus IDE webviews.
 *
 * Satisfies WCAG 2.2 SC 1.4.4 (Resize Text) and SC 1.4.10 (Reflow) by avoiding
 * `body { overflow: hidden }` and fixed `calc(100vh - ...)` heights: `body` is a
 * full-viewport flex column, headers/toolbars wrap naturally, main scroll areas
 * flex to fill remaining space with `min-height: 0; overflow: auto`, and wide
 * two-dimensional tables scroll horizontally inside `.table-scroll-wrapper`.
 */
export function flexShellCss(): string {
  return `
    *, *::before, *::after { box-sizing: border-box; }
    html { height: 100%; }
    body {
      display: flex;
      flex-direction: column;
      height: 100vh;
      margin: 0;
      padding: 0;
    }
    .webview-header {
      flex: 0 0 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .webview-main {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      scroll-padding-top: var(--nexus-scroll-padding-top, 0px);
    }
    .table-scroll-wrapper {
      overflow-x: auto;
      max-width: 100%;
    }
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
  `;
}

/**
 * Pre-mounted ARIA live regions (polite status + assertive alert) for WCAG 2.2
 * SC 4.1.3 (Status Messages). Mounting both containers on initial page load
 * ensures NVDA, JAWS, and VoiceOver register them before updates arrive.
 */
export function liveRegionMarkup(): string {
  return `<div id="webview-live-status" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div><div id="webview-live-alert" class="sr-only" role="alert" aria-live="assertive" aria-atomic="true"></div>`;
}

/**
 * Nonce-safe JavaScript helper (to be embedded inside a webview's existing
 * `<script nonce="...">`) that announces messages through the pre-mounted live
 * regions without shifting keyboard focus.
 */
export function liveRegionScript(): string {
  return `
    function announceLive(message, politeness) {
      const text = String(message == null ? '' : message).trim();
      const id = politeness === 'assertive' ? 'webview-live-alert' : 'webview-live-status';
      const el = document.getElementById(id);
      if (!el) return;
      if (!text) {
        el.textContent = '';
        return;
      }
      if (el.textContent === text) {
        el.textContent = '';
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => { el.textContent = text; });
        } else {
          setTimeout(() => { el.textContent = text; }, 10);
        }
      } else {
        el.textContent = text;
      }
    }
  `;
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
    [contenteditable="true"] {
      min-height: 24px;
      min-width: 24px;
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
      function srOnlySpan(text) {
        return '<span class="sr-only">' + esc(text) + '</span>';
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
      return { esc, ariaLabelAttr, srOnlySpan, editableCellAttrs, createControlId, createLabeledPropertyRow };
    })();
  `;
}
