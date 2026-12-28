import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { GxDiagnosticProvider } from "../../diagnosticProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxMcpToolError } from "../../utils/McpErrorFormatter";
import { GxUriParser } from "../../utils/GxUriParser";

function createFakeDocument(
  uri: vscode.Uri,
  content: string,
  languageId = "genexus",
): vscode.TextDocument {
  const lines = content.split("\n");
  return {
    uri,
    languageId,
    lineCount: lines.length,
    getText: () => content,
    lineAt: (line: number) => ({
      text: lines[line] ?? "",
    }),
    getWordRangeAtPosition: () => undefined,
  } as unknown as vscode.TextDocument;
}

suite("GxDiagnosticProvider", () => {
  test("lintObject lints an unopened target directly during hydration and publishes diagnostics under targetUri", async () => {
    const fsProvider = new GxFileSystemProvider();
    fsProvider.isWorkspaceHydrating = true;
    const analyzeCalls: Array<{ name: string; mode: string; timeout?: number }> = [];
    (fsProvider as any).analyzeObject = async (
      name: string,
      mode: string,
      timeout?: number,
    ) => {
      analyzeCalls.push({ name, mode, timeout });
      return {
        target: name,
        issueCount: 2,
        issues: [
          {
            part: "Source",
            line: 3,
            column: 5,
            snippet: "For Each",
            severity: "Warning",
            code: "GX001",
            description: "Avoid unbounded For Each",
          },
          {
            part: "Variables",
            line: 1,
            column: 1,
            severity: "Error",
            code: "GX002",
            description: "Unused variable &Tmp",
          },
        ],
      };
    };

    const provider = new GxDiagnosticProvider(fsProvider);
    const targetUri = vscode.Uri.parse("gxkb18:/Procedure/LintUnopenedExplicit.gx");
    try {
      const count = await provider.lintObject("LintUnopenedExplicit", targetUri);
      assert.strictEqual(count, 2);
      assert.strictEqual(analyzeCalls.length, 1);
      assert.deepStrictEqual(analyzeCalls[0], {
        name: "LintUnopenedExplicit",
        mode: "linter",
        timeout: 30000,
      });

      const diagnostics = vscode.languages.getDiagnostics(targetUri);
      assert.strictEqual(diagnostics.length, 2);
      assert.strictEqual(diagnostics[0].code, "GX001");
      assert.strictEqual(diagnostics[0].severity, vscode.DiagnosticSeverity.Warning);
      assert.strictEqual(diagnostics[0].message, "Avoid unbounded For Each");
      assert.strictEqual(diagnostics[0].range.start.line, 2);
      assert.strictEqual(diagnostics[0].range.start.character, 4);
      assert.strictEqual(diagnostics[0].range.end.character, 4 + "For Each".length);

      assert.strictEqual(diagnostics[1].code, "GX002");
      assert.strictEqual(diagnostics[1].severity, vscode.DiagnosticSeverity.Error);
      assert.strictEqual(diagnostics[1].message, "Unused variable &Tmp");
    } finally {
      provider.dispose();
    }
  });

  test("lintObject constructs a fallback URI via GxUriParser.toEditorUri when no targetUri is given", async () => {
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).analyzeObject = async (name: string) => ({
      target: name,
      issueCount: 1,
      issues: [
        {
          part: "Source",
          line: 2,
          column: 1,
          severity: "Critical",
          code: "GX010",
          description: "Critical linter finding",
        },
      ],
    });

    const provider = new GxDiagnosticProvider(fsProvider);
    const expectedUri = GxUriParser.toEditorUri("Object", "LintUnopenedFallback");
    try {
      const count = await provider.lintObject("LintUnopenedFallback");
      assert.strictEqual(count, 1);

      const diagnostics = vscode.languages.getDiagnostics(expectedUri);
      assert.strictEqual(diagnostics.length, 1);
      assert.strictEqual(diagnostics[0].code, "GX010");
      assert.strictEqual(diagnostics[0].severity, vscode.DiagnosticSeverity.Error);
      assert.strictEqual(diagnostics[0].message, "Critical linter finding");
    } finally {
      provider.dispose();
    }
  });

  test("lintObject updates every open matching part document using the part filter", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-lint-parts-"));
    const procDir = path.join(shadowRoot, "Procedure");
    fs.mkdirSync(procDir, { recursive: true });
    const sourcePath = path.join(procDir, "LintMultiPartObj.Source.gx");
    const varsPath = path.join(procDir, "LintMultiPartObj.Variables.gx");
    fs.writeFileSync(sourcePath, "For Each\nEndFor\n", "utf8");
    fs.writeFileSync(varsPath, "&Unused\n", "utf8");

    GxUriParser.configureShadowRoot(shadowRoot);
    GxUriParser.clearMirrorIndex();

    const sourceDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(sourcePath));
    const varsDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(varsPath));
    await vscode.languages.setTextDocumentLanguage(sourceDoc, "genexus");
    await vscode.languages.setTextDocumentLanguage(varsDoc, "genexus");

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).analyzeObject = async (name: string) => ({
      target: name,
      issueCount: 2,
      issues: [
        {
          part: "Source",
          line: 1,
          column: 1,
          snippet: "For Each",
          severity: "Warning",
          code: "GX001",
          description: "Source part warning",
        },
        {
          part: "Variables",
          line: 1,
          column: 1,
          snippet: "&Unused",
          severity: "Information",
          code: "GX005",
          description: "Unused variable",
        },
      ],
    });

    const provider = new GxDiagnosticProvider(fsProvider);
    try {
      const count = await provider.lintObject("LintMultiPartObj");
      assert.strictEqual(count, 2);

      const sourceDiagnostics = vscode.languages.getDiagnostics(sourceDoc.uri);
      const varsDiagnostics = vscode.languages.getDiagnostics(varsDoc.uri);

      assert.strictEqual(sourceDiagnostics.length, 1);
      assert.strictEqual(sourceDiagnostics[0].code, "GX001");
      assert.strictEqual(varsDiagnostics.length, 1);
      assert.strictEqual(varsDiagnostics[0].code, "GX005");
    } finally {
      provider.dispose();
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    }
  });

  test("lintObject throws on McpResponse.Err, malformed payloads, and transport errors without clearing prior diagnostics, and clears only on empty issues", async () => {
    const fsProvider = new GxFileSystemProvider();
    const provider = new GxDiagnosticProvider(fsProvider);
    const targetUri = vscode.Uri.parse("gxkb18:/Procedure/LintErrorPreservation.gx");

    try {
      // Seed initial diagnostics
      (fsProvider as any).analyzeObject = async () => ({
        target: "LintErrorPreservation",
        issueCount: 1,
        issues: [
          {
            part: "Source",
            line: 1,
            column: 1,
            severity: "Warning",
            code: "GX001",
            description: "Existing warning",
          },
        ],
      });
      assert.strictEqual(await provider.lintObject("LintErrorPreservation", targetUri), 1);
      assert.strictEqual(vscode.languages.getDiagnostics(targetUri).length, 1);

      // McpResponse.Err (ObjectNotFound) -> throws GxMcpToolError and preserves existing diagnostics
      (fsProvider as any).analyzeObject = async () => ({
        status: "error",
        code: "ObjectNotFound",
        message: "Object not found.",
        target: "LintErrorPreservation",
      });
      await assert.rejects(
        () => provider.lintObject("LintErrorPreservation", targetUri),
        (err: unknown) => {
          assert.ok(err instanceof GxMcpToolError);
          assert.strictEqual(err.payload.code, "ObjectNotFound");
          return true;
        },
      );
      assert.strictEqual(vscode.languages.getDiagnostics(targetUri).length, 1);

      // Malformed payload missing issues array -> throws and preserves existing diagnostics
      (fsProvider as any).analyzeObject = async () => ({ target: "LintErrorPreservation" });
      await assert.rejects(
        () => provider.lintObject("LintErrorPreservation", targetUri),
        /missing issues array/i,
      );
      assert.strictEqual(vscode.languages.getDiagnostics(targetUri).length, 1);

      // Transport error -> rejects and preserves existing diagnostics
      (fsProvider as any).analyzeObject = async () => {
        throw new Error("ECONNREFUSED");
      };
      await assert.rejects(
        () => provider.lintObject("LintErrorPreservation", targetUri),
        /ECONNREFUSED/,
      );
      assert.strictEqual(vscode.languages.getDiagnostics(targetUri).length, 1);

      // Empty issues array -> clears diagnostics and returns 0
      (fsProvider as any).analyzeObject = async () => ({
        target: "LintErrorPreservation",
        issueCount: 0,
        issues: [],
      });
      assert.strictEqual(await provider.lintObject("LintErrorPreservation", targetUri), 0);
      assert.strictEqual(vscode.languages.getDiagnostics(targetUri).length, 0);
    } finally {
      provider.dispose();
    }
  });

  test("refreshDiagnostics preserves existing diagnostics on error/malformed/transport failures and clears only on empty issues", async () => {
    const fsProvider = new GxFileSystemProvider();
    const provider = new GxDiagnosticProvider(fsProvider);
    const docUri = vscode.Uri.parse("gxkb18:/Procedure/RefreshPreservation.Source.gx");
    const doc = createFakeDocument(docUri, "For Each\nEndFor\n");

    try {
      // Seed initial diagnostics
      (fsProvider as any).analyzeObject = async () => ({
        target: "RefreshPreservation",
        issueCount: 1,
        issues: [
          {
            part: "Source",
            line: 1,
            column: 1,
            snippet: "For Each",
            severity: "Warning",
            code: "GX001",
            description: "Existing diagnostic",
          },
        ],
      });
      await provider.refreshDiagnostics(doc);
      assert.strictEqual(vscode.languages.getDiagnostics(docUri).length, 1);

      // McpResponse.Err (LintFailed) -> does not throw and keeps existing diagnostics
      (fsProvider as any).analyzeObject = async () => ({
        status: "error",
        code: "LintFailed",
        message: "Internal linter failure",
        target: "RefreshPreservation",
      });
      await provider.refreshDiagnostics(doc);
      assert.strictEqual(vscode.languages.getDiagnostics(docUri).length, 1);

      // Malformed payload without issues -> does not throw and keeps existing diagnostics
      (fsProvider as any).analyzeObject = async () => ({ status: "ok", result: {} });
      await provider.refreshDiagnostics(doc);
      assert.strictEqual(vscode.languages.getDiagnostics(docUri).length, 1);

      // Transport error -> does not throw and keeps existing diagnostics
      (fsProvider as any).analyzeObject = async () => {
        throw new Error("Socket hang up");
      };
      await provider.refreshDiagnostics(doc);
      assert.strictEqual(vscode.languages.getDiagnostics(docUri).length, 1);

      // Empty issues array -> clears existing diagnostics
      (fsProvider as any).analyzeObject = async () => ({
        target: "RefreshPreservation",
        issueCount: 0,
        issues: [],
      });
      await provider.refreshDiagnostics(doc);
      assert.strictEqual(vscode.languages.getDiagnostics(docUri).length, 0);
    } finally {
      provider.dispose();
    }
  });
});
