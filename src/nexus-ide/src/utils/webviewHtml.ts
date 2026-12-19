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
