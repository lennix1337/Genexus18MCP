import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxTreeItem } from "../gxTreeProvider";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { unwrapMcpResponsePayload } from "../utils/McpResponseEnvelope";
import { GxUriParser } from "../utils/GxUriParser";
import { escapeHtml } from "../utils/htmlEscape";
import {
  accessibleButton,
  accessibleControlsCss,
  createNonce,
  flexShellCss,
  isRetryMessage,
  messagePage,
  renderWebviewShell,
  retryableErrorPage,
  scriptNonceCsp,
  webviewBaseStyles,
} from "../utils/webviewHtml";

/**
 * Validates a message posted by the history webview. Returns the revision to
 * diff, or undefined for anything that is not a well-formed viewDiff request
 * for the object this panel was opened for.
 */
export function parseViewDiffMessage(message: unknown, panelObjName: string): number | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const m = message as { command?: unknown; versionId?: unknown; objName?: unknown };
  if (m.command !== "viewDiff" || m.objName !== panelObjName) return undefined;
  if (typeof m.versionId !== "number" || !Number.isSafeInteger(m.versionId) || m.versionId < 0) {
    return undefined;
  }
  return m.versionId;
}

export class HistoryView {
  private static panels = new Map<string, vscode.WebviewPanel>();

  static async show(
    target: vscode.Uri | GxTreeItem | undefined,
    provider: GxFileSystemProvider,
    historyProvider: any,
  ) {
    const isTreeItem =
      target instanceof GxTreeItem ||
      (!!target &&
        typeof target === "object" &&
        "resourceUri" in target &&
        (target as { resourceUri?: unknown }).resourceUri instanceof vscode.Uri);

    let targetUri: vscode.Uri | undefined;
    let objName = "";

    if (isTreeItem) {
      const item = target as GxTreeItem;
      if (!item.isVirtualGroup) {
        targetUri = item.resourceUri;
        const info = targetUri ? GxUriParser.parse(targetUri) : null;
        objName = info?.name || item.gxName || "";
      }
    } else {
      targetUri =
        (target instanceof vscode.Uri ? target : undefined) ||
        GxUriParser.getActiveGxUri() ||
        undefined;
      const info = targetUri ? GxUriParser.parse(targetUri) : null;
      objName = info?.name || "";
    }

    if (!objName) {
      vscode.window.showErrorMessage(
        "Open or select an object to view its history.",
      );
      return;
    }

    const uriKey = targetUri?.toString() || objName;
    if (this.panels.has(uriKey)) {
      this.panels.get(uriKey)!.reveal(vscode.ViewColumn.Beside);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "gxHistory",
      `History: ${objName}`,
      vscode.ViewColumn.Beside,
      { enableScripts: true, localResourceRoots: [] },
    );

    this.panels.set(uriKey, panel);
    let disposed = false;
    let isLoading = false;

    panel.onDidDispose(() => {
      disposed = true;
      this.panels.delete(uriKey);
      historyProvider.clear(objName);
    });

    const loadHistory = async () => {
      if (isLoading || disposed) return;
      isLoading = true;
      panel.webview.html = messagePage(`Loading history for ${objName}...`, {
        lang: "en",
        title: `History: ${objName}`,
      });

      try {
        const result = await provider.callMcpTool("genexus_history", {
          action: "list",
          name: objName,
        });
        if (disposed) return;

        const payload = unwrapMcpResponsePayload(result);
        if (payload && Array.isArray(payload.history)) {
          const rows = this.renderRows(payload.history);
          panel.webview.html = this.getHtml(objName, rows, panel.webview.cspSource);
        } else {
          panel.webview.html = retryableErrorPage({
            lang: "en",
            title: "History Load Error",
            message: formatMcpErrorMessage("History Error:", result || "History not found."),
            cspSource: panel.webview.cspSource,
          });
        }
      } catch (e) {
        if (!disposed) {
          panel.webview.html = retryableErrorPage({
            lang: "en",
            title: "History Load Error",
            message: formatMcpErrorMessage("History Error:", e),
            cspSource: panel.webview.cspSource,
          });
        }
      } finally {
        isLoading = false;
      }
    };

    panel.webview.onDidReceiveMessage(async (message) => {
      if (isRetryMessage(message)) {
        await loadHistory();
        return;
      }

      const versionId = parseViewDiffMessage(message, objName);
      if (versionId !== undefined) {
        vscode.window.setStatusBarMessage(
          `$(sync~spin) Fetching revision #${versionId} for diff...`,
          3000,
        );
        try {
          const codeResult = await provider.callMcpTool("genexus_history", {
            action: "get_source",
            name: objName,
            versionId,
          });

          const codePayload = unwrapMcpResponsePayload(codeResult);
          if (codePayload && typeof codePayload.source === "string" && codePayload.source.length > 0) {
            const historicalContent = Buffer.from(
              codePayload.source,
              "base64",
            ).toString("utf8");
            const historyUri = vscode.Uri.parse(
              `gx-history:/v${versionId}/${objName}.gx`,
            );
            historyProvider.update(historyUri, historicalContent);

            await vscode.commands.executeCommand(
              "vscode.diff",
              historyUri,
              targetUri!,
              `${objName} (Revision #${versionId}) <-> (Current)`,
            );
          } else {
            vscode.window.showErrorMessage(
              formatMcpErrorMessage(
                "History Error:",
                codeResult ||
                  "The selected revision did not return source code for diff.",
              ),
            );
          }
        } catch (e) {
          vscode.window.showErrorMessage(
            formatMcpErrorMessage("Error fetching revision:", e),
          );
        }
      }
    });

    await loadHistory();
  }

  /** Renders table rows for the given history entries. Exported for testing. */
  static renderRows(history: unknown[]): string {
    const sortedHistory = [...history].reverse();
    return sortedHistory
      .map((entry: any) => {
        const rev = entry ?? {};
        const rawRev =
          rev.version !== undefined && rev.version !== null && rev.version !== ""
            ? rev.version
            : (rev.Id ?? "");
        const diffBtn = accessibleButton({
          label: "Compare (Diff)",
          ariaLabel: `Compare (Diff) revision #${rawRev}`,
          className: "nexus-btn nexus-btn-primary diff-btn",
          dataAttributes: { version: Number(rev.version ?? rev.Id) || 0 },
        });
        return `
                <tr>
                    <td class="rev-cell">#${escapeHtml(rawRev)}</td>
                    <td class="date-cell">${escapeHtml(rev.date || rev.Date || "")}</td>
                    <td>${escapeHtml(rev.user || rev.User || "")}</td>
                    <td class="comment-cell">${rev.comment || rev.Comment ? escapeHtml(rev.comment || rev.Comment) : '<span class="nexus-muted">No comment</span>'}</td>
                    <td class="actions-cell">
                        ${diffBtn}
                    </td>
                </tr>
            `;
      })
      .join("");
  }

  /** Exported for testing. */
  static getHtml(objName: string, rows: string, cspSource: string, nonce = createNonce()): string {
    return renderWebviewShell({
      lang: "en",
      title: `Revision History: ${objName}`,
      csp: scriptNonceCsp(cspSource, nonce),
      styles: `
        ${flexShellCss()}
        ${webviewBaseStyles()}
        ${accessibleControlsCss()}
        body { padding: 20px; overflow: auto; }
        .history-table-wrap { margin-top: 20px; }
        table { width: 100%; border-collapse: collapse; background-color: var(--nexus-bg); border: 1px solid var(--nexus-border); border-radius: 4px; }
        th { background-color: var(--nexus-surface); color: var(--nexus-fg); text-align: left; padding: 12px 10px; font-size: 0.9em; text-transform: uppercase; letter-spacing: 1px; border-bottom: 1px solid var(--nexus-border); }
        td { padding: 10px; border-bottom: 1px solid var(--nexus-border); color: var(--nexus-fg); }
        tr:hover { background-color: var(--nexus-hover-bg); }
        tr:hover .comment-cell, tr:hover .comment-cell .nexus-muted { color: var(--nexus-fg); }
        h1 { font-size: 1.5em; color: var(--nexus-fg); border-bottom: 1px solid var(--nexus-border); padding-bottom: 10px; overflow-wrap: anywhere; }
        .badge { margin-left: 10px; border-radius: 3px; font-size: 0.8em; }
        .rev-cell { font-weight: bold; color: var(--nexus-link-fg); }
        .date-cell { white-space: nowrap; }
        .comment-cell { font-style: italic; color: var(--nexus-muted-fg); }
        .actions-cell { text-align: center; }
        .empty-cell { padding: 20px; text-align: center; color: var(--nexus-muted-fg); }
      `,
      bodyHtml: `
        <h1>Revision History: ${escapeHtml(objName)} <span class="nexus-badge badge">Native SDK</span></h1>
        <div class="table-scroll-wrapper history-table-wrap">
          <table>
            <caption class="sr-only">Revision history for ${escapeHtml(objName)}</caption>
            <thead>
              <tr>
                <th scope="col">Rev</th>
                <th scope="col">Date / Time</th>
                <th scope="col">Author</th>
                <th scope="col">Commit Comment</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>${rows || '<tr><td colspan="5" class="empty-cell">No revisions found.</td></tr>'}</tbody>
          </table>
        </div>
      `,
      scripts: `<script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        const objName = ${JSON.stringify(objName).replace(/</g, "\\u003c")};
        document.addEventListener('click', (event) => {
          const btn = event.target.closest && event.target.closest('.diff-btn');
          if (!btn) return;
          vscode.postMessage({ command: 'viewDiff', versionId: Number(btn.dataset.version), objName });
        });
      </script>`,
    });
  }
}
