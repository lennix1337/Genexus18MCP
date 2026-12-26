import * as assert from "assert";
import {
  GxMcpToolError,
  extractMcpError,
  formatMcpErrorMessage,
  hasMcpError,
  throwIfMcpError,
} from "../../utils/McpErrorFormatter";
import { isMcpSuccessResponse } from "../../utils/McpResponseStatus";

suite("MCP error formatter and response status", () => {
  test("preserves the unknown-outcome code and recovery instruction", () => {
    const payload = extractMcpError({ code: "outcome_unknown", operationKey: "edit-123" });
    assert.strictEqual(payload.code, "outcome_unknown");
    assert.match(
      formatMcpErrorMessage("Save failed:", payload),
      /Operation outcome is unknown.*Inspect the operation before retrying/,
    );
  });

  test("formats canonical object-shaped error payloads with message and hint without [object Object]", () => {
    const canonicalError = {
      status: "error",
      target: "Customer",
      error: {
        code: "DuplicateName",
        message: "An object named Customer already exists.",
        hint: "Choose a unique object name and retry.",
      },
    };

    const extracted = extractMcpError(canonicalError);
    assert.strictEqual(extracted.code, "DuplicateName");
    assert.strictEqual(extracted.error, "An object named Customer already exists.");
    assert.strictEqual(extracted.hint, "Choose a unique object name and retry.");

    const formatted = formatMcpErrorMessage("Failed to create object:", canonicalError);
    assert.ok(formatted.includes("An object named Customer already exists."));
    assert.ok(formatted.includes("Hint: Choose a unique object name and retry."));
    assert.ok(formatted.includes("Object: Customer"));
    assert.ok(!formatted.includes("[object Object]"));
    assert.ok(!formatted.includes('{"'));
  });

  test("parses canonical JSON error payloads wrapped inside Error instances and handles null safely", () => {
    const wrapped = new Error(
      JSON.stringify({
        status: "error",
        error: {
          code: "InvalidStructure",
          message: "Primary key is required.",
          hint: "Mark at least one attribute as key.",
        },
      }),
    );

    const formatted = formatMcpErrorMessage("Save failed:", wrapped);
    assert.ok(formatted.includes("Primary key is required."));
    assert.ok(formatted.includes("Hint: Mark at least one attribute as key."));
    assert.ok(!formatted.includes("[object Object]"));

    const nullFormatted = formatMcpErrorMessage("Save failed:", null);
    assert.strictEqual(nullFormatted, "Save failed: | Unknown failure");
    assert.ok(!nullFormatted.includes("Save failed: Save failed"));
  });

  test("isMcpSuccessResponse accepts canonical ok and legacy Success case-insensitively when no error is present", () => {
    assert.strictEqual(isMcpSuccessResponse({ status: "ok" }), true);
    assert.strictEqual(isMcpSuccessResponse({ status: "OK" }), true);
    assert.strictEqual(isMcpSuccessResponse({ status: " ok " }), true);
    assert.strictEqual(isMcpSuccessResponse({ status: "Success" }), true);
    assert.strictEqual(isMcpSuccessResponse({ status: "success" }), true);
    assert.strictEqual(isMcpSuccessResponse({ status: "ok", error: "" }), true);
    assert.strictEqual(isMcpSuccessResponse({ status: "ok", error: null }), true);

    assert.strictEqual(isMcpSuccessResponse(null), false);
    assert.strictEqual(isMcpSuccessResponse(undefined), false);
    assert.strictEqual(isMcpSuccessResponse("ok"), false);
    assert.strictEqual(isMcpSuccessResponse({}), false);
    assert.strictEqual(isMcpSuccessResponse({ status: "error" }), false);
    assert.strictEqual(isMcpSuccessResponse({ status: "partial" }), false);
    assert.strictEqual(isMcpSuccessResponse({ status: "ok", isError: true }), false);
    assert.strictEqual(isMcpSuccessResponse({ status: "ok", error: "Boom" }), false);
    assert.strictEqual(
      isMcpSuccessResponse({ status: "ok", error: { code: "E", message: "Boom" } }),
      false,
    );
    assert.strictEqual(isMcpSuccessResponse({ status: "Success", ok: false }), false);
    assert.strictEqual(isMcpSuccessResponse({ status: "Success", success: false }), false);
  });

  test("GxMcpToolError preserves structured payload and extractMcpError reads it directly without JSON parsing", () => {
    const canonicalError = {
      status: "error",
      target: "Procedure:CalcTotal",
      part: "Source",
      error: {
        code: "SyntaxError",
        message: "Unexpected token 'EndIf'.",
        hint: "Check matching If/EndIf blocks.",
      },
    };

    const toolError = new GxMcpToolError(canonicalError, "Save failed");
    assert.ok(toolError instanceof Error);
    assert.ok(toolError instanceof GxMcpToolError);
    assert.strictEqual(toolError.name, "GxMcpToolError");
    assert.strictEqual(toolError.message, "Unexpected token 'EndIf'.");
    assert.strictEqual(toolError.rawResult, canonicalError);

    const extracted = extractMcpError(toolError);
    assert.strictEqual(extracted, toolError.payload);
    assert.strictEqual(extracted.code, "SyntaxError");
    assert.strictEqual(extracted.error, "Unexpected token 'EndIf'.");
    assert.strictEqual(extracted.hint, "Check matching If/EndIf blocks.");
    assert.strictEqual(extracted.target, "Procedure:CalcTotal");
    assert.strictEqual(extracted.part, "Source");

    const formatted = formatMcpErrorMessage("Save Error:", toolError);
    assert.ok(formatted.includes("Unexpected token 'EndIf'."));
    assert.ok(formatted.includes("Hint: Check matching If/EndIf blocks."));
    assert.ok(formatted.includes("Object: Procedure:CalcTotal"));
    assert.ok(formatted.includes("Part: Source"));
    assert.ok(!formatted.includes("[object Object]"));
    assert.ok(!formatted.includes('{"'));

    const fallbackError = new GxMcpToolError({ status: "Error" }, "Save failed");
    assert.strictEqual(fallbackError.message, "Save failed");
    assert.strictEqual(formatMcpErrorMessage("Save Error:", fallbackError), "Save Error: | Save failed");

    const unknownOutcome = new GxMcpToolError({ code: "outcome_unknown", status: "error" });
    assert.strictEqual(unknownOutcome.message, "Operation outcome is unknown");
    assert.match(
      formatMcpErrorMessage("Save Error:", unknownOutcome),
      /Operation outcome is unknown.*Inspect the operation before retrying/,
    );
  });

  test("hasMcpError and throwIfMcpError detect string, nested object, isError, and case-insensitive status errors", () => {
    assert.strictEqual(hasMcpError(null), false);
    assert.strictEqual(hasMcpError(undefined), false);
    assert.strictEqual(hasMcpError("error"), false);
    assert.strictEqual(hasMcpError([]), false);
    assert.strictEqual(hasMcpError({ status: "ok", results: [] }), false);
    assert.strictEqual(hasMcpError({ status: "Success", error: "" }), false);
    assert.strictEqual(hasMcpError({ status: "ok", error: "   " }), false);
    assert.strictEqual(hasMcpError({ status: "ok", error: null }), false);
    assert.strictEqual(hasMcpError({ status: "ok", error: false }), false);

    assert.strictEqual(hasMcpError({ error: "Legacy failure" }), true);
    assert.strictEqual(
      hasMcpError({
        status: "error",
        error: { code: "Locked", message: "KB is locked", hint: "Close GeneXus IDE" },
      }),
      true,
    );
    assert.strictEqual(hasMcpError({ isError: true }), true);
    assert.strictEqual(hasMcpError({ status: "error" }), true);
    assert.strictEqual(hasMcpError({ status: "Error" }), true);
    assert.strictEqual(hasMcpError({ status: " ERROR " }), true);

    assert.doesNotThrow(() => throwIfMcpError({ status: "ok", results: [] }));
    assert.doesNotThrow(() => throwIfMcpError([]));
    assert.doesNotThrow(() => throwIfMcpError(null));

    assert.throws(
      () => throwIfMcpError({ error: "Legacy failure" }),
      (err: unknown) =>
        err instanceof GxMcpToolError &&
        err.message === "Legacy failure" &&
        err.payload.error === "Legacy failure",
    );

    assert.throws(
      () =>
        throwIfMcpError({
          status: "error",
          error: { code: "Locked", message: "KB is locked", hint: "Close GeneXus IDE" },
        }),
      (err: unknown) =>
        err instanceof GxMcpToolError &&
        err.message === "KB is locked" &&
        err.payload.code === "Locked" &&
        err.payload.hint === "Close GeneXus IDE",
    );

    assert.throws(
      () => throwIfMcpError({ isError: true }, "Gateway write failed"),
      (err: unknown) =>
        err instanceof GxMcpToolError &&
        err.message === "Gateway write failed" &&
        err.payload.error === "Gateway write failed",
    );
  });
});
