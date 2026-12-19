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
 * `--vscode-*` theme tokens, including high-contrast overrides for
 * `body.vscode-high-contrast` and `body.vscode-high-contrast-light`.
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

/** A static, script-less page (loading/error) with the given text, HTML-escaped. */
export function messagePage(text: unknown): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>${webviewBaseStyles()}
body { padding: 16px; }
</style>
</head>
<body><h1>${escapeHtml(text)}</h1></body>
</html>`;
}
