import * as assert from "assert";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { SseFrameParser, SyncManager } from "../../managers/SyncManager";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxShadowService } from "../../gxShadowService";
import {
  GxGatewayClient,
  GxSubscriptionHttpError,
  MAX_MODERN_RESOURCE_SUBSCRIPTIONS,
} from "../../infra/GxGatewayClient";
import { GX_SCHEME } from "../../constants";

// SyncManager.handleUpdateNotification is invoked from an SSE `data:` line whose
// `params.uri` is a `genexus://objects/<Name>` URI (see BroadcastResourceUpdated in
// Program.Notifications.cs). We drive the private handler directly instead of a real
// SSE connection, since `register()`/`startListening()` opens a real http.request against
// `provider.baseUrl` and would leave a live reconnect timer running in a headless test.
suite("SyncManager - dirty-doc-guarded refresh on resources/updated", () => {
  test("re-hydrates and refreshes a non-dirty open document that matches the updated object", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-sync-clean-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "DebugGravar.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    assert.strictEqual(doc.isDirty, false, "precondition: freshly opened file must not be dirty");

    const fsProvider = new GxFileSystemProvider();

    let invalidatedWith: string | undefined;
    (shadowService as any).invalidateCache = (objectName: string) => {
      invalidatedWith = objectName;
    };

    let hydrateCalledWith: vscode.Uri | undefined;
    (shadowService as any).hydrateOpenedFile = async (uri: vscode.Uri) => {
      hydrateCalledWith = uri;
      return true;
    };

    let fireFileChangeCalledWith: vscode.Uri | undefined;
    (fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
      fireFileChangeCalledWith = uri;
    };

    const syncManager = new SyncManager({ subscriptions: [] } as any, fsProvider, shadowService);
    await (syncManager as any).handleUpdateNotification("genexus://objects/DebugGravar");

    assert.strictEqual(invalidatedWith, "DebugGravar", "expected cache invalidation for the updated object");
    assert.ok(hydrateCalledWith, "expected hydrateOpenedFile to be invoked to refresh the editor");
    assert.strictEqual(hydrateCalledWith!.toString(), doc.uri.toString());
    assert.ok(fireFileChangeCalledWith, "expected fireFileChange to be invoked so VS Code reloads the content");
    assert.strictEqual(fireFileChangeCalledWith!.toString(), doc.uri.toString());
  });

  test("skips a dirty document instead of clobbering unsaved edits", async () => {
    // A distinct object name from the previous test: vscode.workspace.textDocuments
    // accumulates every doc opened so far in the test process, and the handler matches by
    // filename across ALL open docs (by design) — reusing a name would also match the other
    // test's already-open, non-dirty document and hydrate that one instead.
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-sync-dirty-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "DebugGravarDirty.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), "// dirty\n");
    await vscode.workspace.applyEdit(edit);
    assert.strictEqual(doc.isDirty, true, "precondition: the document must be dirty after an unsaved edit");

    const fsProvider = new GxFileSystemProvider();

    (shadowService as any).invalidateCache = () => {};

    let hydrateCalled = false;
    (shadowService as any).hydrateOpenedFile = async () => {
      hydrateCalled = true;
      return true;
    };

    let fireFileChangeCalled = false;
    (fsProvider as any).fireFileChange = () => {
      fireFileChangeCalled = true;
    };

    const syncManager = new SyncManager({ subscriptions: [] } as any, fsProvider, shadowService);
    await (syncManager as any).handleUpdateNotification("genexus://objects/DebugGravarDirty");

    assert.strictEqual(hydrateCalled, false, "hydrateOpenedFile must NOT be invoked for a dirty document");
    assert.strictEqual(fireFileChangeCalled, false, "fireFileChange must NOT be invoked for a dirty document");
  });
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

suite("SseFrameParser - bounded incremental frame trimming", () => {
  test("trims processed frames on every chunk and emits split JSON exactly once", () => {
    const parser = new SseFrameParser(4096);

    const part1 = parser.push('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/resources/updated",');
    assert.deepStrictEqual(part1, [], "incomplete frame must not emit early");
    assert.ok(parser.bufferedLength > 0, "incomplete frame remains buffered");

    const part2 = parser.push('"params":{"uri":"genexus://objects/ProcA"}}\n\n: keepalive\n\n');
    assert.strictEqual(part2.length, 1, "completed frame must emit exactly once");
    assert.deepStrictEqual(JSON.parse(part2[0]), {
      jsonrpc: "2.0",
      method: "notifications/resources/updated",
      params: { uri: "genexus://objects/ProcA" },
    });
    assert.strictEqual(parser.bufferedLength, 0, "processed frames must be trimmed from buffer");

    // Subsequent chunk must not re-emit prior event
    const part3 = parser.push('data: {"method":"notifications/subscriptions/acknowledged"}\n\n');
    assert.strictEqual(part3.length, 1);
    assert.deepStrictEqual(JSON.parse(part3[0]), {
      method: "notifications/subscriptions/acknowledged",
    });
    assert.strictEqual(parser.bufferedLength, 0);
  });

  test("resets buffer safely when an oversized chunk exceeds maxBufferBytes", () => {
    const parser = new SseFrameParser(1024);
    const oversized = "data: " + "x".repeat(2048);
    assert.deepStrictEqual(parser.push(oversized), []);
    assert.strictEqual(parser.bufferedLength, 0, "oversized chunk without delimiter must not leak memory");

    const next = parser.push('data: {"ok":true}\n\n');
    assert.deepStrictEqual(next, ['{"ok":true}']);
    assert.strictEqual(parser.bufferedLength, 0);
  });
});

suite("SyncManager - negotiated MCP subscription transport", () => {
  test("modern 2026-07-28 gateway opens POST /mcp subscriptions/listen and delivers updates with zero 400/405", async () => {
    let sawGetRequest = false;
    let listenHeaders: http.IncomingHttpHeaders | undefined;
    let listenBody: any;
    let activeSseRes: http.ServerResponse | undefined;

    const server = http.createServer((req, res) => {
      if (req.method === "GET") {
        sawGetRequest = true;
        res.writeHead(405).end();
        return;
      }

      let rawBody = "";
      req.on("data", (chunk) => (rawBody += chunk));
      req.on("end", () => {
        const payload = JSON.parse(rawBody);
        if (payload.method === "server/discover") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { supportedVersions: ["2026-07-28"] } }));
          return;
        }

        if (payload.method === "subscriptions/listen") {
          listenHeaders = req.headers;
          listenBody = payload;
          activeSseRes = res;
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "MCP-Protocol-Version": "2026-07-28",
          });
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/subscriptions/acknowledged",
              params: { notifications: payload.params.notifications },
            })}\n\n`,
          );
          return;
        }

        res.writeHead(400).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as import("net").AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}/mcp`;

    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-sync-modern-"));
    const shadowService = new GxShadowService(baseUrl, shadowRoot);
    const fsProvider = new GxFileSystemProvider();
    fsProvider.baseUrl = baseUrl;

    const invalidated: string[] = [];
    (shadowService as any).invalidateCache = (name: string) => {
      invalidated.push(name);
    };

    const syncManager = new SyncManager(
      { subscriptions: [] } as any,
      fsProvider,
      shadowService,
      undefined,
      { refreshDelayMs: 0, initialReconnectDelayMs: 50, maxReconnectDelayMs: 200 },
    );

    try {
      syncManager.start();
      await waitForCondition(() => Boolean(activeSseRes));

      assert.strictEqual(sawGetRequest, false, "modern 2026-07-28 must never issue GET /mcp");
      assert.strictEqual(listenHeaders?.["mcp-protocol-version"], "2026-07-28");
      assert.strictEqual(listenHeaders?.["mcp-method"], "subscriptions/listen");
      assert.ok(listenHeaders?.["mcp-client-id"], "modern request must send Mcp-Client-Id");
      assert.ok(
        Array.isArray(listenBody?.params?.notifications?.resourceSubscriptions),
        "subscriptions/listen must send resourceSubscriptions array",
      );

      activeSseRes!.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/resources/updated",
          params: {
            uri: "genexus://objects/ModernProc",
            resourceUri: "genexus://kb/demo/objects/ModernProc",
          },
        })}\n\n`,
      );

      await waitForCondition(() => invalidated.includes("ModernProc"));
      assert.deepStrictEqual(invalidated, ["ModernProc"], "notification must trigger exactly one refresh");
      assert.strictEqual(syncManager.isPermanentError, false);
    } finally {
      syncManager.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("legacy 2025-11-25 gateway initializes session, calls resources/subscribe, and opens GET /mcp with session headers", async () => {
    const subscribedUris: string[] = [];
    let sseGetHeaders: http.IncomingHttpHeaders | undefined;
    let activeSseRes: http.ServerResponse | undefined;

    const server = http.createServer((req, res) => {
      if (req.method === "GET") {
        sseGetHeaders = req.headers;
        if (!req.headers["mcp-session-id"]) {
          res.writeHead(400).end(JSON.stringify({ error: "Missing MCP-Session-Id header." }));
          return;
        }
        activeSseRes = res;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "MCP-Session-Id": "legacy-session-42",
          "MCP-Protocol-Version": "2025-11-25",
        });
        res.write('event: session\ndata: {"sessionId":"legacy-session-42"}\n\n');
        return;
      }

      let rawBody = "";
      req.on("data", (chunk) => (rawBody += chunk));
      req.on("end", () => {
        const payload = JSON.parse(rawBody);
        if (payload.method === "server/discover") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { supportedVersions: ["2025-11-25"] } }));
          return;
        }
        if (payload.method === "initialize") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "MCP-Session-Id": "legacy-session-42",
            "MCP-Protocol-Version": "2025-11-25",
          });
          res.end(JSON.stringify({ result: { protocolVersion: "2025-11-25" } }));
          return;
        }
        if (payload.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        if (payload.method === "resources/subscribe") {
          subscribedUris.push(payload.params.uri);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { subscribed: true, uri: payload.params.uri } }));
          return;
        }
        res.writeHead(400).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as import("net").AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}/mcp`;

    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-sync-legacy-"));
    const shadowService = new GxShadowService(baseUrl, shadowRoot);
    const fsProvider = new GxFileSystemProvider();
    fsProvider.baseUrl = baseUrl;

    const invalidated: string[] = [];
    (shadowService as any).invalidateCache = (name: string) => {
      invalidated.push(name);
    };

    const syncManager = new SyncManager(
      { subscriptions: [] } as any,
      fsProvider,
      shadowService,
      undefined,
      { refreshDelayMs: 0, initialReconnectDelayMs: 50, maxReconnectDelayMs: 200 },
    );

    try {
      syncManager.start();
      await waitForCondition(() => Boolean(activeSseRes));

      assert.strictEqual(sseGetHeaders?.["mcp-session-id"], "legacy-session-42");
      assert.strictEqual(sseGetHeaders?.["mcp-protocol-version"], "2025-11-25");
      assert.ok(
        subscribedUris.includes("genexus://kb/changes"),
        "legacy session must subscribe to genexus://kb/changes",
      );

      activeSseRes!.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/resources/updated",
          params: { uri: "genexus://objects/LegacyProc" },
        })}\n\n`,
      );

      await waitForCondition(() => invalidated.includes("LegacyProc"));
      assert.deepStrictEqual(invalidated, ["LegacyProc"]);
    } finally {
      syncManager.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("caps modern subscriptions/listen resourceSubscriptions at 128 URIs", async () => {
    let receivedCount = -1;
    const server = http.createServer((req, res) => {
      let rawBody = "";
      req.on("data", (chunk) => (rawBody += chunk));
      req.on("end", () => {
        const payload = JSON.parse(rawBody);
        if (payload.method === "server/discover") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { supportedVersions: ["2026-07-28"] } }));
          return;
        }
        if (payload.method === "subscriptions/listen") {
          receivedCount = payload.params.notifications.resourceSubscriptions.length;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(": ok\n\n");
          return;
        }
        res.writeHead(400).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as import("net").AddressInfo;
    const client = new GxGatewayClient(`http://127.0.0.1:${address.port}/mcp`);

    const manyUris = Array.from({ length: 160 }, (_, idx) => `genexus://objects/Obj${idx}`);
    let stream: Awaited<ReturnType<GxGatewayClient["openSubscriptionStream"]>> | undefined;
    try {
      stream = await client.openSubscriptionStream({
        resourceUris: manyUris,
        onData: () => {},
        onEnd: () => {},
        onError: () => {},
      });
      assert.strictEqual(receivedCount, MAX_MODERN_RESOURCE_SUBSCRIPTIONS);
      assert.strictEqual(stream.subscribedUris.length, MAX_MODERN_RESOURCE_SUBSCRIPTIONS);
    } finally {
      stream?.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("stops reconnecting on permanent HTTP 400 and 405 errors and recovers on reconnect()", async () => {
    for (const permanentStatus of [400, 405]) {
      let attemptCount = 0;
      let shouldSucceed = false;

      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).openSubscriptionStream = async () => {
        attemptCount += 1;
        if (!shouldSucceed) {
          throw new GxSubscriptionHttpError(permanentStatus, `Rejected with ${permanentStatus}`);
        }
        return {
          protocol: "modern" as const,
          subscribedUris: [],
          close: () => {},
        };
      };

      const shadowService = new GxShadowService("http://127.0.0.1:1", os.tmpdir());
      const syncManager = new SyncManager(
        { subscriptions: [] } as any,
        fsProvider,
        shadowService,
        undefined,
        { initialReconnectDelayMs: 25, maxReconnectDelayMs: 100 },
      );

      try {
        syncManager.start();
        await waitForCondition(() => syncManager.isPermanentError);

        // Wait past multiple reconnect intervals to prove no retry loop was scheduled
        await new Promise((resolve) => setTimeout(resolve, 90));
        assert.strictEqual(attemptCount, 1, `HTTP ${permanentStatus} must stop after 1 attempt`);
        assert.strictEqual(syncManager.hasPendingReconnectTimer, false);

        // Recover cleanly when reconnect() is invoked
        shouldSucceed = true;
        syncManager.reconnect();
        await waitForCondition(() => attemptCount === 2);
        assert.strictEqual(syncManager.isPermanentError, false);
      } finally {
        syncManager.dispose();
      }
    }
  });

  test("deduplicates reconnect timers and increases backoff exponentially up to cap", async () => {
    const fsProvider = new GxFileSystemProvider();
    let capturedOnEnd: (() => void) | undefined;
    let capturedOnError: ((err: Error) => void) | undefined;

    (fsProvider as any).openSubscriptionStream = async (opts: any) => {
      capturedOnEnd = opts.onEnd;
      capturedOnError = opts.onError;
      return {
        protocol: "modern" as const,
        subscribedUris: [],
        close: () => {},
      };
    };

    const shadowService = new GxShadowService("http://127.0.0.1:1", os.tmpdir());
    const syncManager = new SyncManager(
      { subscriptions: [] } as any,
      fsProvider,
      shadowService,
      undefined,
      { initialReconnectDelayMs: 100, maxReconnectDelayMs: 400 },
    );

    try {
      assert.strictEqual(syncManager.computeReconnectDelayMs(0), 100);
      assert.strictEqual(syncManager.computeReconnectDelayMs(1), 200);
      assert.strictEqual(syncManager.computeReconnectDelayMs(2), 400);
      assert.strictEqual(syncManager.computeReconnectDelayMs(3), 400, "backoff must cap at maxReconnectDelayMs");

      syncManager.start();
      await waitForCondition(() => Boolean(capturedOnEnd && capturedOnError));

      // Fire both end and error back-to-back: only a single reconnect timer should exist
      capturedOnEnd!();
      capturedOnError!(new Error("socket hang up"));
      assert.strictEqual(syncManager.hasPendingReconnectTimer, true);
      assert.strictEqual(
        syncManager.reconnectAttempt,
        1,
        "deduplicated reconnect scheduling must increment attempt count once",
      );
    } finally {
      syncManager.dispose();
    }
  });
});

suite("SyncManager - hardened manual sync and gxkb18 virtual editor support", () => {
  test("handleUpdateNotification refreshes clean gxkb18: virtual document via fireFileChange", async () => {
    const fsProvider = new GxFileSystemProvider();
    const shadowService = new GxShadowService("http://127.0.0.1:1", os.tmpdir());

    const virtualUri = vscode.Uri.parse(`${GX_SCHEME}:/Procedure/VirtualSyncProc.gx`);
    const fakeDoc = {
      uri: virtualUri,
      isDirty: false,
    } as unknown as vscode.TextDocument;

    const originalTextDocuments = Object.getOwnPropertyDescriptor(
      vscode.workspace,
      "textDocuments",
    );
    Object.defineProperty(vscode.workspace, "textDocuments", {
      configurable: true,
      get: () => [fakeDoc],
    });

    let hydrateCalled = false;
    (shadowService as any).invalidateCache = () => {};
    (shadowService as any).hydrateOpenedFile = async () => {
      hydrateCalled = true;
      return true;
    };

    let firedUri: vscode.Uri | undefined;
    (fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
      firedUri = uri;
    };

    const syncManager = new SyncManager(
      { subscriptions: [] } as any,
      fsProvider,
      shadowService,
      undefined,
      { refreshDelayMs: 0 },
    );

    try {
      await (syncManager as any).handleUpdateNotification("genexus://objects/VirtualSyncProc");
      assert.strictEqual(hydrateCalled, false, "gxkb18: virtual docs must not call hydrateOpenedFile");
      assert.strictEqual(firedUri?.toString(), virtualUri.toString());
    } finally {
      if (originalTextDocuments) {
        Object.defineProperty(vscode.workspace, "textDocuments", originalTextDocuments);
      }
      syncManager.dispose();
    }
  });

  test("syncDocument prompts before overwriting dirty buffer and respects cancellation", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-manual-dirty-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const fsProvider = new GxFileSystemProvider();

    const filePath = path.join(shadowRoot, "DirtyManualProc.gx");
    fs.writeFileSync(filePath, "&A = 1");
    const fakeDirtyDoc = {
      uri: vscode.Uri.file(filePath),
      isDirty: true,
    } as unknown as vscode.TextDocument;

    let hydrateCalls = 0;
    (shadowService as any).invalidateCache = () => {};
    (shadowService as any).hydrateOpenedFile = async () => {
      hydrateCalls += 1;
      return true;
    };
    (fsProvider as any).fireFileChange = () => {};

    const originalShowWarning = vscode.window.showWarningMessage;
    const originalShowInfo = vscode.window.showInformationMessage;
    let promptCount = 0;
    let warningChoice: string | undefined;

    (vscode.window as any).showWarningMessage = async () => {
      promptCount += 1;
      return warningChoice;
    };
    (vscode.window as any).showInformationMessage = async () => undefined;

    const syncManager = new SyncManager({ subscriptions: [] } as any, fsProvider, shadowService);
    try {
      // User cancels prompt
      warningChoice = undefined;
      const cancelled = await syncManager.syncDocument(fakeDirtyDoc);
      assert.strictEqual(cancelled, false);
      assert.strictEqual(promptCount, 1);
      assert.strictEqual(hydrateCalls, 0, "cancelling overwrite prompt must not hydrate");

      // User confirms overwrite
      warningChoice = "Overwrite with KB";
      const confirmed = await syncManager.syncDocument(fakeDirtyDoc);
      assert.strictEqual(confirmed, true);
      assert.strictEqual(promptCount, 2);
      assert.strictEqual(hydrateCalls, 1, "confirming overwrite prompt must hydrate");
    } finally {
      (vscode.window as any).showWarningMessage = originalShowWarning;
      (vscode.window as any).showInformationMessage = originalShowInfo;
      syncManager.dispose();
    }
  });

  test("syncDocument refreshes gxkb18: virtual editors via fireFileChange", async () => {
    const fsProvider = new GxFileSystemProvider();
    const shadowService = new GxShadowService("http://127.0.0.1:1", os.tmpdir());
    const virtualUri = vscode.Uri.parse(`${GX_SCHEME}:/Procedure/ManualVirtualProc.gx`);
    const fakeDoc = {
      uri: virtualUri,
      isDirty: false,
    } as unknown as vscode.TextDocument;

    let hydrateCalled = false;
    let firedUri: vscode.Uri | undefined;
    let infoMessage: string | undefined;
    let onDidSyncCalled = false;

    (shadowService as any).invalidateCache = () => {};
    (shadowService as any).hydrateOpenedFile = async () => {
      hydrateCalled = true;
      return true;
    };
    (fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
      firedUri = uri;
    };

    const originalShowInfo = vscode.window.showInformationMessage;
    (vscode.window as any).showInformationMessage = async (msg: string) => {
      infoMessage = msg;
      return undefined;
    };

    const syncManager = new SyncManager(
      { subscriptions: [] } as any,
      fsProvider,
      shadowService,
      () => {
        onDidSyncCalled = true;
      },
    );

    try {
      const result = await syncManager.syncDocument(fakeDoc);
      assert.strictEqual(result, true);
      assert.strictEqual(hydrateCalled, false);
      assert.strictEqual(firedUri?.toString(), virtualUri.toString());
      assert.strictEqual(onDidSyncCalled, true);
      assert.strictEqual(infoMessage, "Object synchronized with KB.");
    } finally {
      (vscode.window as any).showInformationMessage = originalShowInfo;
      syncManager.dispose();
    }
  });

  test("syncDocument shows error message and suppresses success when hydration returns false", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-manual-fail-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const fsProvider = new GxFileSystemProvider();

    const filePath = path.join(shadowRoot, "FailingProc.gx");
    fs.writeFileSync(filePath, "&A = 1");
    const fakeDoc = {
      uri: vscode.Uri.file(filePath),
      isDirty: false,
    } as unknown as vscode.TextDocument;

    (shadowService as any).invalidateCache = () => {};
    (shadowService as any).hydrateOpenedFile = async () => false;

    let errorMessage: string | undefined;
    let infoMessage: string | undefined;
    const originalShowError = vscode.window.showErrorMessage;
    const originalShowInfo = vscode.window.showInformationMessage;

    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errorMessage = msg;
      return undefined;
    };
    (vscode.window as any).showInformationMessage = async (msg: string) => {
      infoMessage = msg;
      return undefined;
    };

    const syncManager = new SyncManager({ subscriptions: [] } as any, fsProvider, shadowService);
    try {
      const result = await syncManager.syncDocument(fakeDoc);
      assert.strictEqual(result, false);
      assert.ok(errorMessage, "expected error message when hydration returns false");
      assert.strictEqual(infoMessage, undefined, "must not show success message on hydration failure");
    } finally {
      (vscode.window as any).showErrorMessage = originalShowError;
      (vscode.window as any).showInformationMessage = originalShowInfo;
      syncManager.dispose();
    }
  });

  test("syncActiveEditor shows error message when no GeneXus editor is active", async () => {
    const fsProvider = new GxFileSystemProvider();
    const shadowService = new GxShadowService("http://127.0.0.1:1", os.tmpdir());

    const originalActiveEditor = Object.getOwnPropertyDescriptor(
      vscode.window,
      "activeTextEditor",
    );
    Object.defineProperty(vscode.window, "activeTextEditor", {
      configurable: true,
      get: () => undefined,
    });

    let errorMessage: string | undefined;
    const originalShowError = vscode.window.showErrorMessage;
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errorMessage = msg;
      return undefined;
    };

    const syncManager = new SyncManager({ subscriptions: [] } as any, fsProvider, shadowService);
    try {
      const result = await syncManager.syncActiveEditor();
      assert.strictEqual(result, false);
      assert.ok(errorMessage, "expected error message when no active GeneXus editor exists");
    } finally {
      (vscode.window as any).showErrorMessage = originalShowError;
      if (originalActiveEditor) {
        Object.defineProperty(vscode.window, "activeTextEditor", originalActiveEditor);
      }
      syncManager.dispose();
    }
  });
});