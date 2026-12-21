import * as assert from "assert";
import * as vscode from "vscode";
import {
  AiAutoFixPreviewProvider,
  AiAutoFixService,
  AUTO_FIX_PREVIEW_SCHEME,
  buildAutoFixPrompt,
  parseAiFixResponse,
  presentAutoFixResult,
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
});
