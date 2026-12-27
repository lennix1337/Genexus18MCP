import * as assert from "assert";
import {
  getObjectVariables,
  invalidateStructureCache,
  resolveVariableMembers,
} from "../../gxMemberResolver";
import { GxFileSystemProvider } from "../../gxFileSystem";

suite("getObjectVariables - TTL cache", () => {
  test("cache hit within TTL: readObjectVariables called once, both calls return the same data", async () => {
    const fsProvider = new GxFileSystemProvider();
    let callCount = 0;
    (fsProvider as any).readObjectVariables = async () => {
      callCount++;
      return [{ name: "cliente", type: "SDTCliente", length: 0 }];
    };

    const cache = new Map<string, any[]>();
    const first = await getObjectVariables(fsProvider, "MyObject", cache);
    const second = await getObjectVariables(fsProvider, "MyObject", cache);

    assert.strictEqual(callCount, 1, "expected a single fetch within the TTL window");
    assert.deepStrictEqual(first, second);
  });

  test("re-fetchable after cache eviction (proves the entry is not a permanent freeze)", async () => {
    const fsProvider = new GxFileSystemProvider();
    let callCount = 0;
    (fsProvider as any).readObjectVariables = async () => {
      callCount++;
      return [{ name: "x", type: "Character", length: callCount }];
    };

    const cache = new Map<string, any[]>();
    const first = await getObjectVariables(fsProvider, "MyObject", cache);
    assert.strictEqual(callCount, 1);

    // Simulate the caller-owned cache being evicted (e.g. by a future
    // invalidation hook); the TTL machinery must not resurrect stale data
    // and must allow a clean refetch.
    cache.delete("MyObject");
    const second = await getObjectVariables(fsProvider, "MyObject", cache);

    assert.strictEqual(callCount, 2, "expected a refetch after eviction");
    assert.notDeepStrictEqual(first, second);
    // TTL itself is time-based (30s, mirroring hoverProvider.ts's established
    // pattern) and is not independently re-verified here with a fake clock.
  });

  test("empty/non-array result returns [] and does not poison the cache", async () => {
    const fsProvider = new GxFileSystemProvider();
    let callCount = 0;
    (fsProvider as any).readObjectVariables = async () => {
      callCount++;
      return null;
    };

    const cache = new Map<string, any[]>();
    const first = await getObjectVariables(fsProvider, "MyObject", cache);
    assert.deepStrictEqual(first, []);

    const second = await getObjectVariables(fsProvider, "MyObject", cache);
    assert.deepStrictEqual(second, []);
    assert.strictEqual(callCount, 2, "a null result must not be cached, so every call refetches");
  });

  test("deduplicates concurrent in-flight readObjectVariables calls and recovers after error", async () => {
    const fsProvider = new GxFileSystemProvider();
    let callCount = 0;
    let shouldFail = true;
    (fsProvider as any).readObjectVariables = async () => {
      callCount++;
      await new Promise((r) => setTimeout(r, 15));
      if (shouldFail) {
        throw new Error("gateway unavailable");
      }
      return [{ name: "cliente", type: "SDTCliente", length: 0 }];
    };

    const cache = new Map<string, any[]>();
    const [err1, err2] = await Promise.all([
      getObjectVariables(fsProvider, "MyObject", cache),
      getObjectVariables(fsProvider, "myobject", cache),
    ]);
    assert.deepStrictEqual(err1, []);
    assert.deepStrictEqual(err2, []);
    assert.strictEqual(callCount, 1, "concurrent callers must share a single in-flight RPC");

    // Transient error must not poison in-flight map or cache
    shouldFail = false;
    const [ok1, ok2] = await Promise.all([
      getObjectVariables(fsProvider, "MyObject", cache),
      getObjectVariables(fsProvider, "myobject", cache),
    ]);
    assert.strictEqual(callCount, 2, "next concurrent batch should recover and issue one RPC");
    assert.deepStrictEqual(ok1, [{ name: "cliente", type: "SDTCliente", length: 0 }]);
    assert.deepStrictEqual(ok2, ok1);
  });
});

suite("resolveVariableMembers - malformed variable guard & structure cache", () => {
  test("variable with no `type` returns undefined instead of throwing", async () => {
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [{ name: "x" }];

    const cache = new Map<string, any[]>();
    const result = await resolveVariableMembers(fsProvider, "MyObject", "x", "", cache);

    assert.strictEqual(result, undefined);
  });

  test("caches structure fields per type, deduplicates concurrent getStructure calls, and supports scoped invalidation", async () => {
    const fsProvider = new GxFileSystemProvider();
    let structCalls = 0;
    const structCallsByType = new Map<string, number>();

    (fsProvider as any).readObjectVariables = async () => [
      { name: "c1", type: "SDTCliente" },
      { name: "c2", type: "sdtcliente" },
      { name: "p1", type: "SDTPedido" },
    ];
    (fsProvider as any).getStructure = async (typeName: string) => {
      structCalls++;
      const key = typeName.toLowerCase();
      structCallsByType.set(key, (structCallsByType.get(key) ?? 0) + 1);
      await new Promise((r) => setTimeout(r, 15));
      return {
        children: [{ name: `${typeName}Field`, type: "Character" }],
      };
    };

    const cache = new Map<string, any[]>();
    // Concurrent calls for two variables sharing SDTCliente (different casing)
    const [r1, r2, p1] = await Promise.all([
      resolveVariableMembers(fsProvider, "Obj1", "c1", "", cache),
      resolveVariableMembers(fsProvider, "Obj1", "c2", "", cache),
      resolveVariableMembers(fsProvider, "Obj1", "p1", "", cache),
    ]);

    assert.strictEqual(structCallsByType.get("sdtcliente"), 1);
    assert.strictEqual(structCallsByType.get("sdtpedido"), 1);
    assert.strictEqual(structCalls, 2);
    assert.strictEqual(r1?.fields[0]?.name, "SDTClienteField");
    assert.strictEqual(r2?.fields[0]?.name, "SDTClienteField");
    assert.strictEqual(p1?.fields[0]?.name, "SDTPedidoField");

    // Subsequent call hits 30s TTL structure cache
    await resolveVariableMembers(fsProvider, "Obj1", "c1", "sdt", cache);
    assert.strictEqual(structCalls, 2, "warm structure cache must not re-fetch");

    // Scoped invalidation drops only SDTCliente, keeping SDTPedido warm
    invalidateStructureCache("SDTCliente");
    await resolveVariableMembers(fsProvider, "Obj1", "p1", "", cache);
    assert.strictEqual(structCallsByType.get("sdtpedido"), 1, "unrelated structure type must remain cached");

    await resolveVariableMembers(fsProvider, "Obj1", "c1", "", cache);
    assert.strictEqual(structCallsByType.get("sdtcliente"), 2, "invalidated structure type must refetch");

    // Global invalidation clears all cached structures
    invalidateStructureCache();
    await resolveVariableMembers(fsProvider, "Obj1", "p1", "", cache);
    assert.strictEqual(structCallsByType.get("sdtpedido"), 2);
  });

  test("recovers on next request after a transient getStructure failure", async () => {
    const fsProvider = new GxFileSystemProvider();
    let attempts = 0;

    (fsProvider as any).readObjectVariables = async () => [
      { name: "c1", type: "TransientSDT" },
    ];
    (fsProvider as any).getStructure = async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error("timeout");
      }
      return { children: [{ name: "RecoveredField", type: "Character" }] };
    };

    const cache = new Map<string, any[]>();
    const first = await resolveVariableMembers(fsProvider, "Obj1", "c1", "", cache);
    assert.deepStrictEqual(first?.fields, []);
    assert.strictEqual(attempts, 1);

    const second = await resolveVariableMembers(fsProvider, "Obj1", "c1", "", cache);
    assert.strictEqual(second?.fields.length, 1);
    assert.strictEqual(second?.fields[0].name, "RecoveredField");
    assert.strictEqual(attempts, 2);
  });
});
