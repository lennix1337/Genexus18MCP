import * as assert from "assert";
import * as vscode from "vscode";
import {
  AiAutoFixPreviewProvider,
  AiAutoFixService,
  applyPendingAutoFix,
  AUTO_FIX_PREVIEW_SCHEME,
  buildAutoFixPrompt,
  dismissPendingAutoFix,
  parseAiFixResponse,
  presentAutoFixResult,
  spliceWindowReplacement,
} from "../../aiAutoFixService";

async function openGxDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

function makeDiagnostic(
  line: number,
  message: string,
  code?: string,
  severity = vscode.DiagnosticSeverity.Error,
): vscode.Diagnostic {
  const diag = new vscode.Diagnostic(
    new vscode.Range(line, 0, line, 10),
    message,
    severity,
  );
  if (code) {
    diag.code = code;
  }
  return diag;
}

function makeMockModel(options: {
  name?: string;
  maxInputTokens?: number;
  chunks?: string[];
  sendError?: Error;
  onSend?: (
    messages: vscode.LanguageModelChatMessage[],
    reqOptions?: vscode.LanguageModelChatRequestOptions,
    token?: vscode.CancellationToken,
  ) => void;
  countTokens?: (text: string | vscode.LanguageModelChatMessage) => number;
}): vscode.LanguageModelChat {
  return {
    id: "mock-model",
    name: options.name ?? "Mock Copilot Model",
    vendor: "copilot",
    family: "gpt-4o",
    version: "1.0",
    maxInputTokens: options.maxInputTokens ?? 4096,
    countTokens: async (text) => {
      if (options.countTokens) {
        return options.countTokens(text);
      }
      const raw = typeof text === "string" ? text : text.content;
      return Math.ceil(raw.length / 4);
    },
    sendRequest: async (messages, reqOptions, token) => {
      options.onSend?.(messages, reqOptions, token);
      if (options.sendError) {
        throw options.sendError;
      }
      const chunks = options.chunks ?? [];
      async function* stream(): AsyncIterable<string> {
        for (const chunk of chunks) {
          yield chunk;
        }
      }
      return { text: stream() } as vscode.LanguageModelChatResponse;
    },
  };
}

suite("AiAutoFixService - VS Code Language Model API auto-fix", () => {
  test("buildAutoFixPrompt bounds semantic context to fit within maxInputTokens", async () => {
    const hugeContext = JSON.stringify({
      callers: Array.from({ length: 400 }, (_, i) => `CallerProcedure_${i}_WithLongMetadata`),
    });

    const built = await buildAutoFixPrompt({
      objectName: "InvoiceCalc",
      partName: "Source",
      diagnostic: {
        message: "Avoid Commit inside For Each.",
        code: "GX001",
        severity: "Error",
        line: 2,
        column: 5,
      },
      documentText: "For Each\n    Commit\nEndFor\n",
      semanticContext: hugeContext,
      maxInputTokens: 600,
    });

    assert.ok(built.contextTruncated, "expected oversized semantic context to be truncated");
    assert.ok(built.prompt.includes("Avoid Commit inside For Each."));
    assert.ok(built.prompt.includes("For Each"));
    assert.ok(
      built.estimatedTokens <= 600,
      `expected prompt tokens (${built.estimatedTokens}) to fit within maxInputTokens (600)`,
    );
  });

  test("buildAutoFixPrompt slices large documents on complete line bounds with range-scoped instructions", async () => {
    const lines = Array.from(
      { length: 120 },
      (_, i) => `&Line${String(i + 1).padStart(3, "0")} = ${i + 1} // padding_content_for_budget_${i}`,
    );
    lines[59] = "    Commit // diagnostic_target_line_60";
    const largeDoc = lines.join("\n");

    const built = await buildAutoFixPrompt({
      objectName: "LargeProcedure",
      partName: "Source",
      diagnostic: {
        message: "Avoid Commit inside For Each.",
        code: "GX001",
        severity: "Error",
        line: 60,
        column: 5,
      },
      documentText: largeDoc,
      maxInputTokens: 600,
    });

    assert.strictEqual(built.documentTruncated, true);
    assert.strictEqual(built.overflowSingleLine, false);
    assert.ok(built.windowRange, "expected windowRange to be set on truncated document");
    assert.ok(built.windowRange.startLine > 0, "expected startLine to exclude leading lines");
    assert.ok(built.windowRange.endLine < lines.length - 1, "expected endLine to exclude trailing lines");
    assert.ok(
      built.windowRange.startLine <= 59 && built.windowRange.endLine >= 59,
      "expected windowRange to contain diagnostic line (0-based 59)",
    );
    assert.ok(
      !built.prompt.includes("// [Truncated"),
      "expected no inline truncation comment in editable code block",
    );
    assert.ok(
      built.prompt.includes(
        `lines ${built.windowRange.startLine + 1}-${built.windowRange.endLine + 1}`,
      ),
      "expected prompt to instruct model on exact 1-based line range",
    );

    const fenceMatch = built.prompt.match(/```genexus\n([\s\S]*?)\n```/);
    assert.ok(fenceMatch, "expected genexus code block in prompt");
    const expectedWindowText = lines
      .slice(built.windowRange.startLine, built.windowRange.endLine + 1)
      .join("\n");
    assert.strictEqual(
      fenceMatch[1],
      expectedWindowText,
      "expected code block to contain exact complete lines without mid-line clipping",
    );
  });

  test("proposeFix fails closed with copyable prompt when diagnostic line exceeds maxChars", async () => {
    const hugeSingleLine = `&VeryLongExpr = "${"A".repeat(4000)}"`;
    const doc = await openGxDoc(`// header\n${hugeSingleLine}\n// footer\n`);
    const diagnostic = makeDiagnostic(1, "Expression too long.", "GX999");
    let modelCalled = false;

    const model = makeMockModel({
      maxInputTokens: 600,
      chunks: ['{"explanation":"should not run","code":"x"}'],
      onSend: () => {
        modelCalled = true;
      },
    });

    const service = new AiAutoFixService({
      selectChatModels: async () => [model],
    });

    const result = await service.proposeFix({
      document: doc,
      diagnostic,
      objectName: "LongLineProc",
      partName: "Source",
    });

    assert.strictEqual(modelCalled, false, "must not invoke chat model on single-line overflow");
    assert.strictEqual(result.status, "line_too_long");
    if (result.status !== "line_too_long") return;
    assert.ok(result.promptText.includes("Expression too long."));

    let copiedText = "";
    let diffOpened = false;
    const previewProvider = new AiAutoFixPreviewProvider();
    const outcome = await presentAutoFixResult(
      doc,
      "LongLineProc",
      "Source",
      result,
      previewProvider,
      {
        showDiff: async () => {
          diffOpened = true;
        },
        showWarningMessage: async (_msg, ...items) =>
          items.includes("Copy Diagnostic Prompt") ? "Copy Diagnostic Prompt" : undefined,
        showInformationMessage: async () => undefined,
        writeClipboard: async (text) => {
          copiedText = text;
        },
      },
    );

    assert.strictEqual(outcome, "handled");
    assert.strictEqual(diffOpened, false);
    assert.strictEqual(copiedText, result.promptText);
  });

  test("proposeFix and presentAutoFixResult scope truncated edits to windowRange and preserve CRLF", async () => {
    const lines = Array.from(
      { length: 120 },
      (_, i) => `&Var${String(i + 1).padStart(3, "0")} = ${i + 1} // line_body_${i}_padding_text`,
    );
    lines[59] = "    Commit // target_line";
    const crlfDocText = lines.join("\r\n");
    const doc = await openGxDoc(crlfDocText);
    const diagnostic = makeDiagnostic(59, "Avoid Commit inside For Each.", "GX001");

    // Probe the exact window that will be sent for maxInputTokens: 600
    const expectedBuilt = await buildAutoFixPrompt({
      objectName: "LargeCrlfProc",
      partName: "Source",
      diagnostic: {
        message: diagnostic.message,
        code: "GX001",
        severity: "Error",
        line: 60,
        column: 1,
      },
      documentText: doc.getText(),
      maxInputTokens: 600,
    });
    assert.ok(expectedBuilt.windowRange, "expected truncated windowRange");
    const { startLine, endLine } = expectedBuilt.windowRange;
    const originalWindowLines = lines.slice(startLine, endLine + 1);

    // 1. Model returns unchanged slice (LF) -> status: no_change
    const noChangeService = new AiAutoFixService({
      selectChatModels: async () => [
        makeMockModel({
          maxInputTokens: 600,
          chunks: [
            JSON.stringify({
              explanation: "Already clean.",
              code: originalWindowLines.join("\n"),
            }),
          ],
        }),
      ],
    });
    const noChangeResult = await noChangeService.proposeFix({
      document: doc,
      diagnostic,
      objectName: "LargeCrlfProc",
      partName: "Source",
    });
    assert.strictEqual(noChangeResult.status, "no_change");

    // 2. Model returns fixed window slice (LF) -> spliced preview + scoped WorkspaceEdit
    const fixedWindowLines = originalWindowLines.map((line) =>
      line.includes("target_line") ? "    // Commit moved outside loop" : line,
    );
    const fixService = new AiAutoFixService({
      selectChatModels: async () => [
        makeMockModel({
          maxInputTokens: 600,
          chunks: [
            JSON.stringify({
              explanation: "Removed Commit inside loop.",
              code: fixedWindowLines.join("\n"),
            }),
          ],
        }),
      ],
    });
    const proposed = await fixService.proposeFix({
      document: doc,
      diagnostic,
      objectName: "LargeCrlfProc",
      partName: "Source",
    });
    assert.strictEqual(proposed.status, "proposed");
    if (proposed.status !== "proposed") return;
    assert.deepStrictEqual(proposed.windowRange, { startLine, endLine });

    const expectedSpliced = spliceWindowReplacement(
      doc.getText(),
      { startLine, endLine },
      fixedWindowLines.join("\n"),
    );
    assert.strictEqual(proposed.previewCode, expectedSpliced);
    assert.ok(
      proposed.previewCode.includes(lines[0]),
      "expected previewCode to retain lines before windowRange",
    );
    assert.ok(
      proposed.previewCode.includes(lines[lines.length - 1]),
      "expected previewCode to retain lines after windowRange",
    );

    const previewProvider = new AiAutoFixPreviewProvider();
    let capturedPreviewText = "";
    let capturedEditRange: vscode.Range | undefined;
    let capturedReplacement = "";

    const outcome = await presentAutoFixResult(
      doc,
      "LargeCrlfProc",
      "Source",
      proposed,
      previewProvider,
      {
        showDiff: async (_left, right) => {
          capturedPreviewText = previewProvider.provideTextDocumentContent(right);
        },
        showInformationMessage: async (_msg, ...items) =>
          items.includes("Apply Fix") ? "Apply Fix" : undefined,
        applyEdit: async (edit) => {
          const textEdits = edit.get(doc.uri);
          assert.strictEqual(textEdits.length, 1);
          capturedEditRange = textEdits[0].range;
          capturedReplacement = textEdits[0].newText;
          return vscode.workspace.applyEdit(edit);
        },
      },
    );

    assert.strictEqual(outcome, "applied");
    assert.strictEqual(capturedPreviewText, expectedSpliced);
    assert.ok(capturedEditRange, "expected WorkspaceEdit range");
    assert.strictEqual(capturedEditRange.start.line, startLine);
    assert.strictEqual(capturedEditRange.start.character, 0);
    assert.strictEqual(capturedEditRange.end.line, endLine);
    assert.strictEqual(doc.getText(), expectedSpliced);
    if (doc.eol === vscode.EndOfLine.CRLF) {
      assert.ok(
        capturedReplacement.includes("\r\n"),
        "expected replacement text to preserve CRLF line endings",
      );
    }
  });

  test("parseAiFixResponse parses raw JSON, fenced JSON, and prose-wrapped JSON", () => {
    const direct = parseAiFixResponse(
      JSON.stringify({ explanation: "Moved Commit outside loop.", code: "For Each\nEndFor\nCommit\n" }),
    );
    assert.deepStrictEqual(direct, {
      explanation: "Moved Commit outside loop.",
      code: "For Each\nEndFor\nCommit\n",
    });

    const fenced = parseAiFixResponse(
      "Here is the fix:\n```json\n{\"explanation\":\"Removed extra commit\",\"code\":\"For Each\\nEndFor\\n\"}\n```",
    );
    assert.deepStrictEqual(fenced, {
      explanation: "Removed extra commit",
      code: "For Each\nEndFor\n",
    });

    assert.strictEqual(parseAiFixResponse("not valid json at all"), undefined);
    assert.strictEqual(parseAiFixResponse(JSON.stringify({ explanation: "missing code" })), undefined);
  });

  test("proposeFix gathers genexus_analyze mode=context and returns a structured fix proposal", async () => {
    const doc = await openGxDoc("For Each\n    Commit\nEndFor\n");
    const diagnostic = makeDiagnostic(1, "Avoid Commit inside For Each.", "GX001");
    const mcpCalls: Array<{ name: string; args: any }> = [];
    let receivedPrompt = "";

    const model = makeMockModel({
      chunks: [
        '{"explanation": "Move Commit after EndFor to avoid committing per iteration.", ',
        '"code": "For Each\\nEndFor\\nCommit\\n"}',
      ],
      onSend: (messages) => {
        const content = messages[0].content as unknown;
        if (typeof content === "string") {
          receivedPrompt = content;
        } else if (Array.isArray(content)) {
          receivedPrompt = content
            .map((part: any) => (typeof part === "string" ? part : String(part?.value ?? "")))
            .join("");
        }
      },
    });

    const service = new AiAutoFixService({
      selectChatModels: async () => [model],
      callMcpTool: async (name, args) => {
        mcpCalls.push({ name, args });
        return { object: "OrderProcess", tables: ["Order"] };
      },
    });

    const result = await service.proposeFix({
      document: doc,
      diagnostic,
      objectName: "OrderProcess",
      partName: "Source",
    });

    assert.strictEqual(result.status, "proposed");
    if (result.status === "proposed") {
      assert.strictEqual(result.code, "For Each\nEndFor\nCommit\n");
      assert.ok(result.explanation.includes("Move Commit after EndFor"));
      assert.strictEqual(result.modelName, "Mock Copilot Model");
    }
    assert.strictEqual(mcpCalls.length, 1);
    assert.strictEqual(mcpCalls[0].name, "genexus_analyze");
    assert.strictEqual(mcpCalls[0].args.mode, "context");
    assert.ok(receivedPrompt.includes("OrderProcess"));
    assert.ok(receivedPrompt.includes('"tables":["Order"]'));
  });

  test("proposeFix falls back from mode=context to mode=summary and to document-only on failure", async () => {
    const doc = await openGxDoc("For Each\n    Commit\nEndFor\n");
    const diagnostic = makeDiagnostic(1, "Avoid Commit inside For Each.", "GX001");
    const attemptedModes: string[] = [];

    const model = makeMockModel({
      chunks: [
        JSON.stringify({
          explanation: "Moved Commit outside loop.",
          code: "For Each\nEndFor\nCommit\n",
        }),
      ],
    });

    const service = new AiAutoFixService({
      selectChatModels: async () => [model],
      callMcpTool: async (_name, args) => {
        attemptedModes.push(args.mode);
        throw new Error(`mode ${args.mode} unavailable`);
      },
    });

    const result = await service.proposeFix({
      document: doc,
      diagnostic,
      objectName: "OrderProcess",
      partName: "Source",
    });

    assert.deepStrictEqual(attemptedModes, ["context", "summary"]);
    assert.strictEqual(result.status, "proposed");
  });

  test("proposeFix returns no_model and presentAutoFixResult offers copyable diagnostic prompt", async () => {
    const doc = await openGxDoc("For Each\n    Commit\nEndFor\n");
    const diagnostic = makeDiagnostic(1, "Avoid Commit inside For Each.", "GX001");

    const service = new AiAutoFixService({
      selectChatModels: async () => [],
    });

    const result = await service.proposeFix({
      document: doc,
      diagnostic,
      objectName: "OrderProcess",
      partName: "Source",
    });

    assert.strictEqual(result.status, "no_model");
    if (result.status !== "no_model") return;
    assert.ok(result.promptText.includes("Avoid Commit inside For Each."));

    const infoMessages: string[] = [];
    let copiedText = "";
    const previewProvider = new AiAutoFixPreviewProvider();

    const outcome = await presentAutoFixResult(
      doc,
      "OrderProcess",
      "Source",
      result,
      previewProvider,
      {
        showInformationMessage: async (msg, ...items) => {
          infoMessages.push(msg);
          return items.includes("Copy Diagnostic Prompt")
            ? "Copy Diagnostic Prompt"
            : undefined;
        },
        writeClipboard: async (text) => {
          copiedText = text;
        },
      },
    );

    assert.strictEqual(outcome, "handled");
    assert.ok(infoMessages[0].includes("No VS Code chat model is available"));
    assert.strictEqual(copiedText, result.promptText);
  });

  test("proposeFix handles vscode.LanguageModelError consent refusal cleanly", async () => {
    const doc = await openGxDoc("For Each\n    Commit\nEndFor\n");
    const diagnostic = makeDiagnostic(1, "Avoid Commit inside For Each.", "GX001");

    const model = makeMockModel({
      sendError: vscode.LanguageModelError.NoPermissions("User declined access"),
    });

    const service = new AiAutoFixService({
      selectChatModels: async () => [model],
    });

    const result = await service.proposeFix({
      document: doc,
      diagnostic,
      objectName: "OrderProcess",
      partName: "Source",
    });

    assert.strictEqual(result.status, "model_error");
    if (result.status !== "model_error") return;
    assert.strictEqual(result.code, "NoPermissions");

    const infoMessages: string[] = [];
    const previewProvider = new AiAutoFixPreviewProvider();
    await presentAutoFixResult(doc, "OrderProcess", "Source", result, previewProvider, {
      showInformationMessage: async (msg) => {
        infoMessages.push(msg);
        return undefined;
      },
    });
    assert.ok(infoMessages[0].includes("declined"));
  });

  test("proposeFix honors CancellationToken cancellation cleanly", async () => {
    const doc = await openGxDoc("For Each\n    Commit\nEndFor\n");
    const diagnostic = makeDiagnostic(1, "Avoid Commit inside For Each.", "GX001");
    const cts = new vscode.CancellationTokenSource();

    const model = makeMockModel({
      chunks: ["part1", "part2"],
      onSend: () => {
        cts.cancel();
      },
    });

    const service = new AiAutoFixService({
      selectChatModels: async () => [model],
    });

    const result = await service.proposeFix(
      {
        document: doc,
        diagnostic,
        objectName: "OrderProcess",
        partName: "Source",
      },
      cts.token,
    );

    assert.strictEqual(result.status, "cancelled");
    cts.dispose();
  });

  test("presentAutoFixResult opens diff preview and applies edit only on explicit user confirmation", async () => {
    const doc = await openGxDoc("For Each\n    Commit\nEndFor\n");
    const previewProvider = new AiAutoFixPreviewProvider();
    const proposed = {
      status: "proposed" as const,
      explanation: "Move Commit after EndFor.",
      code: "For Each\nEndFor\nCommit\n",
      modelName: "Mock Copilot Model",
      promptText: "prompt",
    };

    let diffOpened = false;
    let previewTextAtDiffTime = "";
    let appliedEdits = 0;

    // 1. User cancels after preview -> no WorkspaceEdit applied
    const cancelOutcome = await presentAutoFixResult(
      doc,
      "OrderProcess",
      "Source",
      proposed,
      previewProvider,
      {
        showDiff: async (left, right, title) => {
          diffOpened = true;
          assert.strictEqual(left.toString(), doc.uri.toString());
          assert.strictEqual(right.scheme, AUTO_FIX_PREVIEW_SCHEME);
          assert.ok(title.includes("OrderProcess"));
          previewTextAtDiffTime = previewProvider.provideTextDocumentContent(right);
        },
        showInformationMessage: async () => "Cancel",
        applyEdit: async () => {
          appliedEdits++;
          return true;
        },
      },
    );

    assert.strictEqual(cancelOutcome, "cancelled");
    assert.strictEqual(diffOpened, true);
    assert.strictEqual(previewTextAtDiffTime, proposed.code);
    assert.strictEqual(appliedEdits, 0, "must not apply edit when user cancels");

    // 2. User clicks Apply Fix -> WorkspaceEdit applied with proposed code
    let appliedReplacement = "";
    const applyOutcome = await presentAutoFixResult(
      doc,
      "OrderProcess",
      "Source",
      proposed,
      previewProvider,
      {
        showDiff: async () => {},
        showInformationMessage: async (_msg, ...items) =>
          items.includes("Apply Fix") ? "Apply Fix" : undefined,
        applyEdit: async (edit) => {
          appliedEdits++;
          const entries = edit.get(doc.uri);
          appliedReplacement = entries[0]?.newText ?? "";
          return true;
        },
      },
    );

    assert.strictEqual(applyOutcome, "applied");
    assert.strictEqual(appliedEdits, 1);
    assert.strictEqual(appliedReplacement, proposed.code);
  });

  test("presentAutoFixResult persists preview on toast dismissal and supports delayed apply, stale check, and dismiss", async () => {
    const doc = await openGxDoc("Line 0\nFor Each\n    Commit\nEndFor\nLine 4");
    const previewProvider = new AiAutoFixPreviewProvider();
    const proposed = {
      status: "proposed" as const,
      explanation: "Move Commit after EndFor.",
      code: "For Each\nEndFor\nCommit",
      windowRange: { startLine: 1, endLine: 3 },
      modelName: "Mock Copilot Model",
      promptText: "prompt",
    };

    let previewUri: vscode.Uri | undefined;
    let appliedCount = 0;

    // 1. User dismisses toast (returns undefined) -> preview and proposal remain active
    const dismissToastOutcome = await presentAutoFixResult(
      doc,
      "OrderProcess",
      "Source",
      proposed,
      previewProvider,
      {
        showDiff: async (_left, right) => {
          previewUri = right;
        },
        showInformationMessage: async () => undefined,
        applyEdit: async () => {
          appliedCount++;
          return true;
        },
      },
    );

    assert.strictEqual(dismissToastOutcome, "pending");
    assert.strictEqual(appliedCount, 0);
    assert.ok(previewUri, "expected previewUri to be captured");
    assert.strictEqual(previewProvider.has(previewUri), true);
    assert.ok(
      previewProvider.provideTextDocumentContent(previewUri).includes("Line 0"),
      "expected persisted preview content to remain available after toast closes",
    );
    assert.ok(
      previewProvider.getProposal(previewUri),
      "expected pending proposal metadata to remain stored",
    );

    // 2. Delayed apply applies only windowRange and removes preview entry
    const delayedOutcome = await applyPendingAutoFix(
      previewUri,
      previewProvider,
      {
        showInformationMessage: async () => undefined,
        applyEdit: async (edit) => {
          appliedCount++;
          return vscode.workspace.applyEdit(edit);
        },
      },
      doc,
    );

    assert.strictEqual(delayedOutcome, "applied");
    assert.strictEqual(appliedCount, 1);
    assert.strictEqual(doc.getText(), "Line 0\nFor Each\nEndFor\nCommit\nLine 4");
    assert.strictEqual(previewProvider.has(previewUri), false);
    assert.strictEqual(previewProvider.getProposal(previewUri), undefined);

    // 3. Delayed apply rejects stale proposal when document.version changes
    const staleDoc = await openGxDoc("A\nB\nC");
    let stalePreviewUri: vscode.Uri | undefined;
    await presentAutoFixResult(
      staleDoc,
      "StaleProc",
      "Source",
      {
        status: "proposed",
        explanation: "Fix line B.",
        code: "B_fixed",
        windowRange: { startLine: 1, endLine: 1 },
        modelName: "Mock Copilot Model",
        promptText: "prompt",
      },
      previewProvider,
      {
        showDiff: async (_left, right) => {
          stalePreviewUri = right;
        },
        showInformationMessage: async () => undefined,
      },
    );
    assert.ok(stalePreviewUri);

    // Mutate document so staleDoc.version increments
    const userEdit = new vscode.WorkspaceEdit();
    userEdit.insert(staleDoc.uri, new vscode.Position(0, 0), "// edited\n");
    await vscode.workspace.applyEdit(userEdit);

    const warnings: string[] = [];
    let staleApplied = false;
    const staleOutcome = await applyPendingAutoFix(
      stalePreviewUri,
      previewProvider,
      {
        showWarningMessage: async (msg) => {
          warnings.push(msg);
          return undefined;
        },
        applyEdit: async () => {
          staleApplied = true;
          return true;
        },
      },
      staleDoc,
    );

    assert.strictEqual(staleOutcome, "stale");
    assert.strictEqual(staleApplied, false);
    assert.ok(warnings[0].includes("changed while previewing"));
    assert.strictEqual(previewProvider.has(stalePreviewUri), false);

    // 4. Explicit dismiss cleans up preview content and metadata
    let dismissPreviewUri: vscode.Uri | undefined;
    await presentAutoFixResult(
      staleDoc,
      "DismissProc",
      "Source",
      {
        status: "proposed",
        explanation: "Fix line.",
        code: "X",
        modelName: "Mock Copilot Model",
        promptText: "prompt",
      },
      previewProvider,
      {
        showDiff: async (_left, right) => {
          dismissPreviewUri = right;
        },
        showInformationMessage: async () => undefined,
      },
    );
    assert.ok(dismissPreviewUri);
    assert.strictEqual(previewProvider.has(dismissPreviewUri), true);
    assert.strictEqual(dismissPendingAutoFix(dismissPreviewUri, previewProvider), true);
    assert.strictEqual(previewProvider.has(dismissPreviewUri), false);
    assert.strictEqual(previewProvider.getProposal(dismissPreviewUri), undefined);
  });

  test("spliceWindowReplacement preserves CRLF and LF line endings and preview commands are registered", async () => {
    const crlfOriginal = "L0\r\nL1\r\nL2\r\nL3\r\n";
    const crlfSpliced = spliceWindowReplacement(
      crlfOriginal,
      { startLine: 1, endLine: 2 },
      "L1_fixed\nL2_fixed",
    );
    assert.strictEqual(crlfSpliced, "L0\r\nL1_fixed\r\nL2_fixed\r\nL3\r\n");

    const lfOriginal = "L0\nL1\nL2\nL3\n";
    const lfSpliced = spliceWindowReplacement(
      lfOriginal,
      { startLine: 1, endLine: 2 },
      "L1_fixed\r\nL2_fixed",
    );
    assert.strictEqual(lfSpliced, "L0\nL1_fixed\nL2_fixed\nL3\n");

    const commands = await vscode.commands.getCommands(true);
    assert.ok(
      commands.includes("nexus-ide.autoFix.apply"),
      "expected nexus-ide.autoFix.apply command to be registered",
    );
    assert.ok(
      commands.includes("nexus-ide.autoFix.dismiss"),
      "expected nexus-ide.autoFix.dismiss command to be registered",
    );
  });
});
