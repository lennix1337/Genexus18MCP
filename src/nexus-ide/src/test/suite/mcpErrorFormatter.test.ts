import * as assert from "assert";
import { formatMcpErrorMessage, extractMcpError } from "../../utils/McpErrorFormatter";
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
});
