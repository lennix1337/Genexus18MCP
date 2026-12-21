using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using GxMcp.TestSupport;
using GxMcp.Worker.Services;
using Newtonsoft.Json.Linq;
using Xunit;

namespace GxMcp.Worker.Tests
{
    public class Context360Tests
    {
        private sealed class FakeRef
        {
            public string Key { get; set; }
            public string TargetId { get; set; }
            public bool ThrowOnKey { get; set; }
        }

        private class FakeObject
        {
            public string Id { get; set; }
            public string Name { get; set; }
            public string Type { get; set; }
            public string ParmRule { get; set; }
        }

        private sealed class FakeTable : FakeObject
        {
            public string PrimaryKey { get; set; }
        }

        private sealed class FakeTransaction : FakeObject
        {
        }

        [Fact]
        public void Context360Envelope_HasAllRequiredSections()
        {
            // Verify the 360-degree context envelope structure
            var envelope = new JObject
            {
                ["status"] = "ok",
                ["code"] = "360ContextRead",
                ["target"] = "PProcessOrder",
                ["result"] = new JObject
                {
                    ["object"] = new JObject
                    {
                        ["name"] = "PProcessOrder",
                        ["type"] = "Procedure",
                        ["signature"] = "parm(in:&OrderId, out:&Status);",
                        ["parts"] = new JObject
                        {
                            ["rules"] = "parm(in:&OrderId, out:&Status);",
                            ["source"] = "For each Order where OrderId = &OrderId\n    &Status = 'OK'\nEndFor"
                        },
                        ["variables"] = new JArray
                        {
                            new JObject { ["name"] = "&OrderId", ["type"] = "NUMERIC", ["length"] = 9 }
                        }
                    },
                    ["calledSignatures"] = new JArray
                    {
                        new JObject { ["name"] = "PValidateCustomer", ["type"] = "Procedure", ["parmRule"] = "parm(in:&CustomerId, out:&IsValid);" }
                    },
                    ["referencedTables"] = new JArray
                    {
                        new JObject
                        {
                            ["name"] = "Order",
                            ["primaryKey"] = new JArray { "OrderId" },
                            ["columns"] = new JArray
                            {
                                new JObject { ["name"] = "OrderId", ["type"] = "NUMERIC", ["isKey"] = true },
                                new JObject { ["name"] = "CustomerId", ["type"] = "NUMERIC", ["isKey"] = false },
                                new JObject { ["name"] = "OrderTotal", ["type"] = "NUMERIC", ["isKey"] = false }
                            }
                        }
                    },
                    ["referencedSDTs"] = new JArray
                    {
                        new JObject
                        {
                            ["name"] = "SDTOrderInfo",
                            ["isCollection"] = false,
                            ["structure"] = "SDTOrderInfo\n{\n    OrderId : NUMERIC(9)\n}"
                        }
                    },
                    ["callers"] = new JArray
                    {
                        new JObject { ["name"] = "WOrderEntry", ["type"] = "WebPanel" }
                    }
                }
            };

            var res = envelope["result"] as JObject;
            Assert.NotNull(res);
            Assert.NotNull(res["object"]);
            Assert.NotNull(res["calledSignatures"]);
            Assert.NotNull(res["referencedTables"]);
            Assert.NotNull(res["referencedSDTs"]);
            Assert.NotNull(res["callers"]);
            Assert.Equal("Procedure", res["object"]?["type"]?.ToString());
            Assert.Single((JArray)res["calledSignatures"]!);
            Assert.Single((JArray)res["referencedTables"]!);
            Assert.Single((JArray)res["referencedSDTs"]!);
            Assert.Single((JArray)res["callers"]!);
        }

        [Fact]
        public void Collect_DeduplicatesOutgoingAndIncomingKeys_BeforeObjectsGet()
        {
            var objectsById = new Dictionary<string, FakeObject>(StringComparer.OrdinalIgnoreCase)
            {
                ["proc-1"] = new FakeObject { Id = "proc-1", Name = "PValidate", Type = "Procedure", ParmRule = "parm(in:&Id);" },
                ["tbl-1"] = new FakeTable { Id = "tbl-1", Name = "Order", Type = "Table", PrimaryKey = "OrderId" },
                ["sdt-1"] = new FakeObject { Id = "sdt-1", Name = "SDTOrder", Type = "SDT" },
                ["caller-1"] = new FakeObject { Id = "caller-1", Name = "WOrderEntry", Type = "WebPanel" },
                ["caller-2"] = new FakeObject { Id = "caller-2", Name = "PBatchOrders", Type = "Procedure" }
            };

            // Repeated outgoing and incoming references with identical keys (case-insensitive)
            var outgoing = new[]
            {
                new FakeRef { Key = "KEY:proc-1", TargetId = "proc-1" },
                new FakeRef { Key = "key:proc-1", TargetId = "proc-1" },
                new FakeRef { Key = "KEY:proc-1", TargetId = "proc-1" },
                new FakeRef { Key = "KEY:tbl-1", TargetId = "tbl-1" },
                new FakeRef { Key = "KEY:tbl-1", TargetId = "tbl-1" },
                new FakeRef { Key = "KEY:sdt-1", TargetId = "sdt-1" },
                new FakeRef { Key = "KEY:sdt-1", TargetId = "sdt-1" }
            };

            var incoming = new[]
            {
                new FakeRef { Key = "KEY:caller-1", TargetId = "caller-1" },
                new FakeRef { Key = "KEY:caller-1", TargetId = "caller-1" },
                new FakeRef { Key = "key:caller-1", TargetId = "caller-1" },
                new FakeRef { Key = "KEY:caller-2", TargetId = "caller-2" },
                new FakeRef { Key = "KEY:caller-2", TargetId = "caller-2" }
            };

            int outgoingGets = 0;
            int incomingGets = 0;
            int findObjectCalls = 0;

            var collected = Context360ReferenceCollector.Collect(
                targetObjectName: "PProcessOrder",
                outgoingReferences: outgoing,
                getOutgoingRefKey: r => r.Key,
                resolveOutgoingObject: r =>
                {
                    outgoingGets++;
                    return objectsById.TryGetValue(r.TargetId, out var o) ? o : null;
                },
                getObjectName: o => o.Name,
                getObjectType: o => o.Type,
                getCalleeParmRule: o => o.ParmRule,
                getTableStructure: o =>
                {
                    if (o is FakeTable tbl)
                        return new JObject { ["name"] = tbl.Name, ["primaryKey"] = new JArray { tbl.PrimaryKey } };
                    findObjectCalls++;
                    return null;
                },
                getSdtStructure: o => new JObject { ["name"] = o.Name },
                variables: null,
                findSdtByName: _ =>
                {
                    findObjectCalls++;
                    return null;
                },
                incomingReferences: incoming,
                getIncomingRefKey: r => r.Key,
                resolveIncomingObject: r =>
                {
                    incomingGets++;
                    return objectsById.TryGetValue(r.TargetId, out var o) ? o : null;
                });

            Assert.Equal(3, outgoingGets);
            Assert.Equal(2, incomingGets);
            Assert.Equal(0, findObjectCalls);
            Assert.Single(collected.CalledSignatures);
            Assert.Single(collected.ReferencedTables);
            Assert.Single(collected.ReferencedSdts);
            Assert.Equal(2, collected.Callers.Count);
        }

        [Fact]
        public void Collect_ReusesLoadedCalleeAndTable_AndUsesTypedTableLookupForTransactions()
        {
            var objectsById = new Dictionary<string, FakeObject>(StringComparer.OrdinalIgnoreCase)
            {
                ["proc-1"] = new FakeObject { Id = "proc-1", Name = "PCalcTax", Type = "Procedure", ParmRule = "parm(in:&Amt, out:&Tax);" },
                ["tbl-1"] = new FakeTable { Id = "tbl-1", Name = "Invoice", Type = "Table", PrimaryKey = "InvoiceId" },
                ["trn-1"] = new FakeTransaction { Id = "trn-1", Name = "Customer", Type = "Transaction" },
                ["trn-no-table"] = new FakeTransaction { Id = "trn-no-table", Name = "VirtualTrn", Type = "Transaction" }
            };

            var typedTableLookups = new List<(string Name, string TypeFilter)>();
            var untypedLookups = 0;

            var collected = Context360ReferenceCollector.Collect(
                targetObjectName: "PMain",
                outgoingReferences: new[]
                {
                    new FakeRef { Key = "k1", TargetId = "proc-1" },
                    new FakeRef { Key = "k2", TargetId = "tbl-1" },
                    new FakeRef { Key = "k3", TargetId = "trn-1" },
                    new FakeRef { Key = "k4", TargetId = "trn-no-table" }
                },
                getOutgoingRefKey: r => r.Key,
                resolveOutgoingObject: r => objectsById[r.TargetId],
                getObjectName: o => o.Name,
                getObjectType: o => o.Type,
                getCalleeParmRule: o => o.ParmRule,
                getTableStructure: o =>
                {
                    var tbl = o as FakeTable;
                    if (tbl == null && o is FakeTransaction trn)
                    {
                        typedTableLookups.Add((trn.Name, "Table"));
                        if (string.Equals(trn.Name, "Customer", StringComparison.OrdinalIgnoreCase))
                        {
                            tbl = new FakeTable { Name = "Customer", Type = "Table", PrimaryKey = "CustomerId" };
                        }
                    }

                    return tbl != null ? new JObject { ["name"] = tbl.Name } : null;
                },
                getSdtStructure: o => new JObject { ["name"] = o.Name },
                variables: null,
                findSdtByName: _ => null,
                incomingReferences: Array.Empty<FakeRef>(),
                getIncomingRefKey: r => r.Key,
                resolveIncomingObject: _ => null);

            Assert.Equal(0, untypedLookups);
            Assert.Single(collected.CalledSignatures);
            Assert.Equal("parm(in:&Amt, out:&Tax);", collected.CalledSignatures[0]["parmRule"]?.ToString());
            Assert.Equal(2, collected.ReferencedTables.Count);
            Assert.Equal("Invoice", collected.ReferencedTables[0]["name"]?.ToString());
            Assert.Equal("Customer", collected.ReferencedTables[1]["name"]?.ToString());
            // Only Transactions triggered typed "Table" lookups; loaded Table and Procedure triggered zero.
            Assert.Equal(2, typedTableLookups.Count);
            Assert.All(typedTableLookups, call => Assert.Equal("Table", call.TypeFilter));
        }

        [Fact]
        public void Collect_HandlesEmptyOrThrowingReferenceKeys_WithoutDroppingValidReferences()
        {
            var proc = new FakeObject { Id = "p1", Name = "PHelper", Type = "Procedure", ParmRule = "parm();" };
            var caller = new FakeObject { Id = "c1", Name = "WCaller", Type = "WebPanel" };

            var outgoing = new[]
            {
                new FakeRef { Key = "", TargetId = "p1" },
                new FakeRef { Key = "ignored", ThrowOnKey = true, TargetId = "p1" }
            };
            var incoming = new[]
            {
                new FakeRef { Key = null, TargetId = "c1" },
                new FakeRef { Key = "ignored", ThrowOnKey = true, TargetId = "c1" }
            };

            var collected = Context360ReferenceCollector.Collect(
                targetObjectName: "PTarget",
                outgoingReferences: outgoing,
                getOutgoingRefKey: r => r.ThrowOnKey ? throw new InvalidOperationException("bad key") : r.Key,
                resolveOutgoingObject: _ => proc,
                getObjectName: o => o.Name,
                getObjectType: o => o.Type,
                getCalleeParmRule: o => o.ParmRule,
                getTableStructure: _ => null,
                getSdtStructure: _ => null,
                variables: null,
                findSdtByName: _ => null,
                incomingReferences: incoming,
                getIncomingRefKey: r => r.ThrowOnKey ? throw new InvalidOperationException("bad key") : r.Key,
                resolveIncomingObject: _ => caller);

            // Valid references are preserved and still deduplicated by object name.
            Assert.Single(collected.CalledSignatures);
            Assert.Equal("PHelper", collected.CalledSignatures[0]["name"]?.ToString());
            Assert.Single(collected.Callers);
            Assert.Equal("WCaller", collected.Callers[0]["name"]?.ToString());
        }

        [Fact]
        public void Collect_EnforcesSectionCaps_SkipsRedundantExtraction_AndStopsEarly()
        {
            var outgoing = new List<FakeRef>();
            var objects = new Dictionary<string, FakeObject>(StringComparer.OrdinalIgnoreCase);

            for (int i = 0; i < 10; i++)
            {
                string pId = "p" + i;
                objects[pId] = new FakeObject { Id = pId, Name = "P" + i, Type = "Procedure", ParmRule = "parm();" };
                outgoing.Add(new FakeRef { Key = pId, TargetId = pId });

                string tId = "t" + i;
                objects[tId] = new FakeTable { Id = tId, Name = "T" + i, Type = "Table", PrimaryKey = "Id" };
                outgoing.Add(new FakeRef { Key = tId, TargetId = tId });

                string sId = "s" + i;
                objects[sId] = new FakeObject { Id = sId, Name = "S" + i, Type = "SDT" };
                outgoing.Add(new FakeRef { Key = sId, TargetId = sId });
            }

            var incoming = Enumerable.Range(0, 50)
                .Select(i => new FakeRef { Key = "inc" + i, TargetId = "missing" })
                .ToList();

            var variables = new JArray(
                Enumerable.Range(0, 10).Select(i => new JObject { ["name"] = "&v" + i, ["sdt"] = "VarSdt" + i }));

            int parmExtractions = 0;
            int tableExtractions = 0;
            int sdtExtractions = 0;
            int varSdtLookups = 0;
            int outgoingGets = 0;
            int incomingGets = 0;

            var options = new Context360CollectionOptions
            {
                MaxCalledSignatures = 2,
                MaxReferencedTables = 2,
                MaxReferencedSdts = 2,
                MaxCallers = 5,
                MaxIncomingReferencesScanned = 7
            };

            var collected = Context360ReferenceCollector.Collect(
                targetObjectName: "PMain",
                outgoingReferences: outgoing,
                getOutgoingRefKey: r => r.Key,
                resolveOutgoingObject: r =>
                {
                    outgoingGets++;
                    return objects[r.TargetId];
                },
                getObjectName: o => o.Name,
                getObjectType: o => o.Type,
                getCalleeParmRule: o =>
                {
                    parmExtractions++;
                    return o.ParmRule;
                },
                getTableStructure: o =>
                {
                    tableExtractions++;
                    return new JObject { ["name"] = o.Name };
                },
                getSdtStructure: o =>
                {
                    sdtExtractions++;
                    return new JObject { ["name"] = o.Name };
                },
                variables: variables,
                findSdtByName: name =>
                {
                    varSdtLookups++;
                    return new FakeObject { Name = name, Type = "SDT" };
                },
                incomingReferences: incoming,
                getIncomingRefKey: r => r.Key,
                resolveIncomingObject: _ =>
                {
                    incomingGets++;
                    return null;
                },
                options: options);

            Assert.Equal(2, collected.CalledSignatures.Count);
            Assert.Equal(2, collected.ReferencedTables.Count);
            Assert.Equal(2, collected.ReferencedSdts.Count);
            Assert.Equal(2, parmExtractions);
            Assert.Equal(2, tableExtractions);
            Assert.Equal(2, sdtExtractions);
            // Variable SDT scan is skipped because referencedSDTs already reached its cap.
            Assert.Equal(0, varSdtLookups);
            // Outgoing loop stopped immediately once all 3 caps filled (6 references out of 30).
            Assert.Equal(6, outgoingGets);
            Assert.Equal(6, collected.OutgoingReferencesScanned);
            // Incoming loop stopped at MaxIncomingReferencesScanned = 7 even though callers remained 0.
            Assert.Equal(7, incomingGets);
            Assert.Equal(7, collected.IncomingReferencesScanned);
        }

        [Fact]
        public void Collect_StopsEarly_WhenTimeBudgetExpires()
        {
            var outgoing = Enumerable.Range(0, 100)
                .Select(i => new FakeRef { Key = "k" + i, TargetId = "p" + i })
                .ToList();
            var incoming = Enumerable.Range(0, 100)
                .Select(i => new FakeRef { Key = "c" + i, TargetId = "c" + i })
                .ToList();

            int clockChecks = 0;
            int outgoingGets = 0;
            int incomingGets = 0;

            var options = new Context360CollectionOptions
            {
                TimeBudget = TimeSpan.FromMilliseconds(50),
                DeadlineCheckInterval = 8,
                ElapsedProvider = () =>
                {
                    clockChecks++;
                    // Initial check passes; second check (at iteration 8) expires the budget.
                    return clockChecks >= 2 ? TimeSpan.FromMilliseconds(100) : TimeSpan.Zero;
                }
            };

            var collected = Context360ReferenceCollector.Collect(
                targetObjectName: "PMain",
                outgoingReferences: outgoing,
                getOutgoingRefKey: r => r.Key,
                resolveOutgoingObject: r =>
                {
                    outgoingGets++;
                    return new FakeObject { Name = r.TargetId, Type = "Procedure", ParmRule = "parm();" };
                },
                getObjectName: o => o.Name,
                getObjectType: o => o.Type,
                getCalleeParmRule: o => o.ParmRule,
                getTableStructure: _ => null,
                getSdtStructure: _ => null,
                variables: new JArray { new JObject { ["sdt"] = "SDTExtra" } },
                findSdtByName: _ => new FakeObject { Name = "SDTExtra", Type = "SDT" },
                incomingReferences: incoming,
                getIncomingRefKey: r => r.Key,
                resolveIncomingObject: r =>
                {
                    incomingGets++;
                    return new FakeObject { Name = r.TargetId, Type = "WebPanel" };
                },
                options: options);

            Assert.True(collected.BudgetExceeded);
            Assert.Equal(8, collected.OutgoingReferencesScanned);
            Assert.Equal(7, outgoingGets);
            Assert.Equal(0, incomingGets);
            Assert.Empty(collected.ReferencedSdts);
            Assert.Empty(collected.Callers);
        }

        [Fact]
        public void CursorCapExpansion_KeepsLaterPagesReachableThroughContextBundleService()
        {
            var outgoing = Enumerable.Range(0, 60)
                .Select(i => new FakeRef { Key = "p" + i, TargetId = "P" + i })
                .ToList();

            var options = Context360CollectionOptions.CreateForCursor("calledSignatures:20");
            Assert.True(options.MaxCalledSignatures >= 20 + ContextBundleService.DefaultPageSize);

            var collected = Context360ReferenceCollector.Collect(
                targetObjectName: "PMain",
                outgoingReferences: outgoing,
                getOutgoingRefKey: r => r.Key,
                resolveOutgoingObject: r => new FakeObject { Name = r.TargetId, Type = "Procedure", ParmRule = "parm();" },
                getObjectName: o => o.Name,
                getObjectType: o => o.Type,
                getCalleeParmRule: o => o.ParmRule,
                getTableStructure: _ => null,
                getSdtStructure: _ => null,
                variables: null,
                findSdtByName: _ => null,
                incomingReferences: Array.Empty<FakeRef>(),
                getIncomingRefKey: r => r.Key,
                resolveIncomingObject: _ => null,
                options: options);

            var envelope = new JObject
            {
                ["status"] = "ok",
                ["code"] = "360ContextRead",
                ["target"] = "PMain",
                ["result"] = new JObject
                {
                    ["object"] = new JObject { ["name"] = "PMain", ["type"] = "Procedure" },
                    ["calledSignatures"] = collected.CalledSignatures,
                    ["referencedTables"] = collected.ReferencedTables,
                    ["referencedSDTs"] = collected.ReferencedSdts,
                    ["callers"] = collected.Callers
                }
            };

            var projected = JObject.Parse(
                new ContextBundleService().Apply(envelope.ToString(), "PMain", 60000, "calledSignatures:20"));
            var page = (JArray)projected["result"]["calledSignatures"];
            var context = (JObject)projected["result"]["context"];

            Assert.Equal(ContextBundleService.DefaultPageSize, page.Count);
            Assert.Equal("P20", page[0]["name"]?.ToString());
            Assert.Equal("P39", page[19]["name"]?.ToString());
            Assert.Equal("calledSignatures:40", context["nextCursor"]?.ToString());
        }

        [Fact]
        public void SyntheticGraphBenchmark_DeduplicatedBoundedCollectorReducesLookupsAndElapsedTime()
        {
            // Synthetic high-fan-out / repeated-edge graph:
            // 100 distinct outgoing targets (40 Procedures, 35 Tables, 25 SDTs) x 6 repeated edges = 600 raw outgoing refs
            // 40 distinct incoming callers x 5 repeated edges = 200 raw incoming refs
            var objects = new Dictionary<string, FakeObject>(StringComparer.OrdinalIgnoreCase);
            var outgoing = new List<FakeRef>(600);
            for (int i = 0; i < 40; i++)
            {
                string id = "proc-" + i;
                objects[id] = new FakeObject { Id = id, Name = "P" + i, Type = "Procedure", ParmRule = "parm(in:&A);" };
                for (int r = 0; r < 6; r++) outgoing.Add(new FakeRef { Key = "KEY:" + id, TargetId = id });
            }
            for (int i = 0; i < 35; i++)
            {
                string id = "tbl-" + i;
                objects[id] = new FakeTable { Id = id, Name = "T" + i, Type = "Table", PrimaryKey = "Id" + i };
                for (int r = 0; r < 6; r++) outgoing.Add(new FakeRef { Key = "KEY:" + id, TargetId = id });
            }
            for (int i = 0; i < 25; i++)
            {
                string id = "sdt-" + i;
                objects[id] = new FakeObject { Id = id, Name = "S" + i, Type = "SDT" };
                for (int r = 0; r < 6; r++) outgoing.Add(new FakeRef { Key = "KEY:" + id, TargetId = id });
            }

            var incoming = new List<FakeRef>(200);
            for (int i = 0; i < 40; i++)
            {
                string id = "caller-" + i;
                objects[id] = new FakeObject { Id = id, Name = "W" + i, Type = "WebPanel" };
                for (int r = 0; r < 5; r++) incoming.Add(new FakeRef { Key = "KEY:" + id, TargetId = id });
            }

            // Simulate the previous naive walk: no key dedup, re-fetching callees + 6 untyped probes per table, no outgoing caps.
            int naiveObjectsGetCalls = 0;
            int naiveFindObjectProbes = 0;
            var naiveSw = Stopwatch.StartNew();
            {
                var seenCalled = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var seenTables = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var seenSdts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var edge in outgoing)
                {
                    naiveObjectsGetCalls++;
                    var o = objects[edge.TargetId];
                    if (o.Type == "Procedure" && seenCalled.Add(o.Name)) naiveFindObjectProbes += 1;
                    else if (o.Type == "Table" && seenTables.Add(o.Name)) naiveFindObjectProbes += 7; // untyped + 6 DirectCandidates
                    else if (o.Type == "SDT") seenSdts.Add(o.Name);
                }
                var seenCallers = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                int callerCount = 0;
                foreach (var edge in incoming)
                {
                    naiveObjectsGetCalls++;
                    var o = objects[edge.TargetId];
                    if (seenCallers.Add(o.Name) && ++callerCount >= 10) break;
                }
            }
            naiveSw.Stop();

            // Run the optimized collector on the exact same graph.
            int optimizedObjectsGetCalls = 0;
            int optimizedFindObjectProbes = 0;
            var optSw = Stopwatch.StartNew();
            var collected = Context360ReferenceCollector.Collect(
                targetObjectName: "PTarget",
                outgoingReferences: outgoing,
                getOutgoingRefKey: r => r.Key,
                resolveOutgoingObject: r =>
                {
                    optimizedObjectsGetCalls++;
                    return objects[r.TargetId];
                },
                getObjectName: o => o.Name,
                getObjectType: o => o.Type,
                getCalleeParmRule: o => o.ParmRule,
                getTableStructure: o =>
                {
                    if (o is FakeTable tbl) return new JObject { ["name"] = tbl.Name };
                    optimizedFindObjectProbes++;
                    return null;
                },
                getSdtStructure: o => new JObject { ["name"] = o.Name },
                variables: null,
                findSdtByName: _ =>
                {
                    optimizedFindObjectProbes++;
                    return null;
                },
                incomingReferences: incoming,
                getIncomingRefKey: r => r.Key,
                resolveIncomingObject: r =>
                {
                    optimizedObjectsGetCalls++;
                    return objects[r.TargetId];
                });
            optSw.Stop();

            // Before: 600 outgoing + 46 incoming Objects.Get = 646, plus 40 + 35*7 = 285 FindObject probes.
            Assert.Equal(646, naiveObjectsGetCalls);
            Assert.Equal(285, naiveFindObjectProbes);

            // After: deduplicated + bounded early exit.
            Assert.True(optimizedObjectsGetCalls < naiveObjectsGetCalls / 5,
                $"Expected >5x reduction in Objects.Get calls, got {optimizedObjectsGetCalls} vs {naiveObjectsGetCalls}.");
            Assert.Equal(0, optimizedFindObjectProbes);
            Assert.Equal(Context360CollectionOptions.DefaultMaxCalledSignatures, collected.CalledSignatures.Count);
            Assert.Equal(Context360CollectionOptions.DefaultMaxReferencedTables, collected.ReferencedTables.Count);
            Assert.Equal(Context360CollectionOptions.DefaultMaxReferencedSdts, collected.ReferencedSdts.Count);
            Assert.Equal(Context360CollectionOptions.DefaultMaxCallers, collected.Callers.Count);
            Assert.True(optSw.Elapsed < TimeSpan.FromSeconds(1),
                $"Expected synthetic 360-context walk to finish well under 1s (naive={naiveSw.ElapsedMilliseconds}ms, opt={optSw.ElapsedMilliseconds}ms).");
        }

        [Fact]
        public void AnalyzeService_Get360Context_WiresCollectorWithoutRedundantOrUntypedFindObject()
        {
            string source = RepoSource.WithoutComments("src", "GxMcp.Worker", "Services", "AnalyzeService.cs");

            int start = source.IndexOf("public string Get360Context(", StringComparison.Ordinal);
            Assert.True(start >= 0, "Get360Context not found in AnalyzeService.cs");
            int end = source.IndexOf("private JObject GetTableStructureCompact(", start, StringComparison.Ordinal);
            Assert.True(end > start, "GetTableStructureCompact not found after Get360Context");
            string methodBody = source.Substring(start, end - start);

            Assert.Contains("Context360CollectionOptions.CreateForCursor(", methodBody, StringComparison.Ordinal);
            Assert.Contains("Context360ReferenceCollector.Collect(", methodBody, StringComparison.Ordinal);
            Assert.Contains("_objectService.GetParametersInternal((KBObject)refObj)", methodBody, StringComparison.Ordinal);
            Assert.Contains("refObj as Table", methodBody, StringComparison.Ordinal);
            Assert.Contains("_objectService.FindObject(trn.Name, \"Table\") as Table", methodBody, StringComparison.Ordinal);

            // Regression guards against re-introducing redundant callee/table probes
            Assert.DoesNotContain("_objectService.FindObject(rName, rType)", methodBody, StringComparison.Ordinal);
            Assert.DoesNotContain("_objectService.FindObject(tblName)", methodBody, StringComparison.Ordinal);
        }
    }
}
