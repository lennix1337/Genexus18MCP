import * as assert from "assert";
import * as vscode from "vscode";
import {
  createAbortError,
  isAbortError,
  linkCancellationToken,
  throwIfCancelled,
  toAbortSignal,
} from "../../utils/cancellation";

suite("utils/cancellation", () => {
  test("isAbortError matches Error instances with name AbortError or code ABORT_ERR and plain { code: 'ABORT_ERR' } objects", () => {
    assert.strictEqual(isAbortError(createAbortError()), true);

    const namedErr = new Error("aborted");
    namedErr.name = "AbortError";
    assert.strictEqual(isAbortError(namedErr), true);

    const codedErr = new Error("aborted") as NodeJS.ErrnoException;
    codedErr.code = "ABORT_ERR";
    assert.strictEqual(isAbortError(codedErr), true);

    assert.strictEqual(isAbortError({ code: "ABORT_ERR" }), true);
    assert.strictEqual(isAbortError({ code: "ABORT_ERR", message: "cancelled" }), true);

    assert.strictEqual(isAbortError(new Error("boom")), false);
    assert.strictEqual(isAbortError({ code: "OTHER_ERR" }), false);
    assert.strictEqual(isAbortError({ name: "AbortError" }), false);
    assert.strictEqual(isAbortError(null), false);
    assert.strictEqual(isAbortError(undefined), false);
    assert.strictEqual(isAbortError("ABORT_ERR"), false);
  });

  test("throwIfCancelled throws an AbortError only when signal is aborted", () => {
    const controller = new AbortController();
    assert.doesNotThrow(() => throwIfCancelled(undefined));
    assert.doesNotThrow(() => throwIfCancelled(controller.signal));

    controller.abort();
    assert.throws(() => throwIfCancelled(controller.signal), (err: unknown) => isAbortError(err));
  });

  test("toAbortSignal preserves undefined signal when omitted and passes through AbortSignal", () => {
    const omitted = toAbortSignal(undefined);
    assert.strictEqual(omitted.signal, undefined);
    assert.doesNotThrow(() => omitted.dispose());

    const controller = new AbortController();
    const passthrough = toAbortSignal(controller.signal);
    assert.strictEqual(passthrough.signal, controller.signal);
    assert.doesNotThrow(() => passthrough.dispose());
  });

  test("toAbortSignal safely handles stubbed {} CancellationToken without throwing", () => {
    const stubToken = {} as vscode.CancellationToken;
    const { signal, dispose } = toAbortSignal(stubToken);
    assert.ok(signal instanceof AbortSignal);
    assert.strictEqual(signal.aborted, false);
    assert.doesNotThrow(() => dispose());
  });

  test("toAbortSignal bridges live and pre-cancelled CancellationToken instances", () => {
    const preCancelled = new vscode.CancellationTokenSource();
    preCancelled.cancel();
    try {
      const { signal, dispose } = toAbortSignal(preCancelled.token);
      assert.ok(signal instanceof AbortSignal);
      assert.strictEqual(signal.aborted, true);
      assert.doesNotThrow(() => dispose());
    } finally {
      preCancelled.dispose();
    }

    const live = new vscode.CancellationTokenSource();
    try {
      const { signal, dispose } = toAbortSignal(live.token);
      assert.ok(signal instanceof AbortSignal);
      assert.strictEqual(signal.aborted, false);
      live.cancel();
      assert.strictEqual(signal.aborted, true);
      dispose();
    } finally {
      live.dispose();
    }
  });

  test("linkCancellationToken always returns an AbortSignal even when token is omitted or stubbed", () => {
    const omitted = linkCancellationToken(undefined);
    assert.ok(omitted.signal instanceof AbortSignal);
    assert.strictEqual(omitted.signal.aborted, false);
    assert.doesNotThrow(() => omitted.dispose());

    const stubbed = linkCancellationToken({} as vscode.CancellationToken);
    assert.ok(stubbed.signal instanceof AbortSignal);
    assert.strictEqual(stubbed.signal.aborted, false);
    assert.doesNotThrow(() => stubbed.dispose());

    const live = new vscode.CancellationTokenSource();
    try {
      const linked = linkCancellationToken(live.token);
      assert.ok(linked.signal instanceof AbortSignal);
      assert.strictEqual(linked.signal.aborted, false);
      live.cancel();
      assert.strictEqual(linked.signal.aborted, true);
      linked.dispose();
    } finally {
      live.dispose();
    }
  });
});
