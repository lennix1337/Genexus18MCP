# Required Events save isolation

`requireObjectSave=true` uses the restricted U16 candidate described in
[Events save candidate](events-save-u16-candidate.md). Unverified SDK hashes,
object/part types, direct callbacks, destinations, cache removal, or broker
suppression return `ObjectSaveIsolationUnverified` before persistence. Dry runs
include the dynamic preflight result and a `writeBlocker` when ineligible, and
say what they did not do (see [Preview scope](#preview-scope)).
There is no caller-controlled bypass flag. Live candidate validation is pending.

This is separate from the KB/version destination guard. A correct destination
does not establish that save handlers have no automatic effects.

## Routing and failure evidence

`genexus_edit` already forwards the option in this upstream baseline; the
legacy `genexus_patch` now does too. `genexus_write` validates its facade
arguments and forwards supported Events patch requests to the same
`PatchService.ApplyPatch` path. The isolation check runs after dry-run handling
and the pre-write version check, before the full snapshot or SDK write.

The original complete-save receipt remains available for legacy paths.
`ObjectSaveIncomplete` preserves the actual part persistence state when any
required evidence is absent. Its classification is tested through the same
pure receipt function used in production. Revision advancement requires a
numeric increase, or a later lastUpdate, and still requires the upstream
`metadataStampPersisted` evidence. A changed/decreased revision alone is
insufficient.

## Preview scope

A `requireObjectSave` preview checks the textual patch and the isolation
preflight (SDK bundle, pins, callbacks, brokers). It runs no SDK validation of
the Events source and no save, so it cannot say the save will succeed:

| Field | Meaning |
| :--- | :--- |
| `patchMatch` | The patch matched the current source. |
| `isolationEligible` | The preflight accepted the bundle, pins and callbacks (`objectSaveIsolation.verified`). |
| `validationExecuted` | Always `false`: no SDK validation ran. |
| `saveExecuted` | Always `false`: nothing was saved. |
| `persistabilityVerified` | Always `false` for a preview; only a completed, verified save establishes persistence. |
| `semanticValidation` | `{performed: false, reason}`: the SDK's validation of the Events source (unknown functions, syntax) runs only inside the part save, which a preview must not run. |
| `previewScope` | The same statement in words. |
| `canApply` | Whether this exact request could be applied now: the patch matched (or leaves the source unchanged), the isolation audit accepted the destination, bundle and callbacks, `patch.indentation` (when `mode=validate`) would not refuse it, and `baseVersion` was sent. It is the field to read first. |
| `applyBlockers` | Present only when `canApply` is `false`: every independent reason, in the order the checks run, each as `{code, layer, message, remediation, evidence?}`. Fixing the first one does not reveal the next one later. |
| `previewSummary` | One sentence with the verdict, the first blocker, and the statements that nothing was written and the SDK validated nothing. |
| `writeAttempted` | Always `false` for a preview. |

A preview keeps `status: ok` and `code: Applied` for compatibility: the textual
simulation did succeed. That pair is not permission to write; `canApply` is. A
preview carries no `next_legal_actions`, because there is nothing to build,
preview or undo, and a blocked one never suggests an apply that cannot happen.

A clean preview followed by a failed save is expected when the SDK rejects the
source only at save time: it validates the Events source in `eventsPart.Save()`.
The failure then says where and why (see below). Checked on a disposable GeneXus
18 U16 Knowledge Base: an in-memory `KBObject.Validate(OutputMessages)` on a copy
of the object returned `false` for such a source but produced no messages, so it
is not used; and `SkipValidation=true` of the object save does not apply to the
earlier part save.

## Why the save is refused before any write

`ObjectSaveIsolationUnverified` is the envelope; `reasonCode` and `blockers[]`
say which prerequisite failed and who owns the fix. The preflight evaluates every
independent prerequisite before refusing, so one pass reports all of them.

| Code | Layer | Meaning | Who fixes it |
| :--- | :--- | :--- | :--- |
| `WriteDestinationPinsMissing` | pins | Neither `GXMCP_EXPECTED_KB_PATH` nor `GXMCP_EXPECTED_KB_VERSION` reaches the Worker. The isolated save never runs unguarded. | The Gateway owner: set both in the environment that launches the Gateway (for example the `env` block of the MCP client's server entry), after confirming them with the SDK, and restart the Gateway. |
| `WriteDestinationConfigurationIncomplete` | pins | Only one pin is set (`evidence.missing` names the other). | Same. |
| `WriteDestinationKbMismatch` | destination | The opened KB is not the pinned one (the preflight reports identity hashes, not paths). | Correct the pin or open the right KB. |
| `WriteDestinationVersionMismatch` | destination | The KB's active version is not the pinned version. | Restore it with `genexus_kb_version action=set_active`, `targetVersion` equal to the pin and `autoUpdate=false`, or correct the pin. |
| `WriteDestinationVersionNotWritable` | destination | The pinned version is frozen or its writability is unknown. | Pin a writable version. |
| `SdkBundleNotAudited` | sdk-bundle | The loaded SDK/WorkWithPlus bundle is not one of the audited ones (`evidence.loadedBundle` lists each assembly's hash prefix and file version, `evidence.auditedBundles` the audited ids). **Pins do not fix this.** | An audit of that exact bundle (see below). There is no allowlist by version number. |
| `SdkBundleAssemblyMissing`, `SdkBundleAssemblyAmbiguous`, `SdkBundleAuditFailed` | sdk-bundle | A required assembly is not loaded, two implementations of one assembly are loaded, or the complete-bundle audit failed. | Same. |
| `PatternInstancesNotVerified` | sdk-bundle | The bundle is audited, but its native proof covers only Knowledge Bases without pattern instances and this one has some (the message gives the count), or they could not be counted. | Not fixable by configuration: a proof that covers pattern instances is needed first. |
| `UnverifiedObjectPart`, `UnverifiedSdkCallback`, `IsolationTargetTypeUnsupported` | object, callbacks | The object has a part type, a direct callback or a type outside the audited set. | Not fixable by configuration. |
| `IsolationPreflightFailed` | preflight | Any other preflight failure, with its message and exception type. | Read the Worker log for that request (the response's `correlationId`, when it carries one). |

When any pin is set, the destination fence that runs before the preflight refuses
a partial, divergent or unwritable destination first, with the same
`WriteDestination*` codes, `persisted: false` and `writeAttempted: false` (its
envelope reports the expected and actual KB as it always has). The preflight takes
the same decision for what the fence cannot see, such as a version that changes
between the two, and for the case where neither pin is set.

A preview adds more reasons it cannot apply, listed before the isolation ones in
the order the request is judged: `PatchNoMatch`; `IndentationMismatch` or
`IndentationNotComparable`, the refusal `patch.indentation.mode=validate` would
raise on the real write (layer `patch`; the preview reports it and goes on, so
without this entry it would say the request can be applied); and
`BaseVersionRequired` (no `baseVersion`; `expectedVersion` is its alias).

Only the audited bundles are eligible (`evidence.auditedBundles` lists their ids):

| Bundle id | Recognized by | Native proof |
| :--- | :--- | :--- |
| `18.0.16.189550`, `18.0.16.189595` | The hashes of the assemblies listed in `EventsSaveIsolation`, each with the exact WorkWithPlus implementation when that package is loaded. | [Events canonical snapshot](events-canonical-snapshot.md). |
| `18.0.16.189158+wwp16.2.0.8386` (the official GeneXus 18 U16 release) | The complete-bundle manifest `config/events-u16-wwp16.2-189158-audit.json` (452 files): the same WorkWithPlus bytes on the first build of GeneXus 18 U16. | A synthetic WebPanel in a test Knowledge Base that has a pattern instance, 2026-11-13; see [The other GeneXus 18 U16 builds](#the-other-genexus-18-u16-builds). |
| `18.0.16.189513+wwp16.2.0.8386` | The complete-bundle manifest `config/events-u16-wwp16.2-189513-audit.json` (452 files), same WorkWithPlus. | The same proof, run on build 189513, 2026-11-13 ([same section](#the-other-genexus-18-u16-builds)). |
| `18.0.16.189552+wwp16.2.0.8386` | The complete-bundle manifest `config/events-u16-wwp16.2-189552-audit.json` (452 files), same WorkWithPlus. | The same proof, run on build 189552, 2026-11-13 ([same section](#the-other-genexus-18-u16-builds)). |
| `18.0.16.189595+wwp16.2.0.8386` | The complete-bundle manifest `config/events-u16-wwp16.2-audit.json` (452 files). | A synthetic WebPanel with a persisted WorkWithPlus host in a test Knowledge Base, 2026-10-14 ([Events canonical snapshot](events-canonical-snapshot.md)). |
| `18.0.16.189647+wwp16.2.0.8386` | The complete-bundle manifest `config/events-u16-wwp16.2-189647-audit.json` (452 files): the same WorkWithPlus bytes on the later SDK build that GeneXus 18 U16 shipped; 426 of the 452 files differ from the 189595 manifest, among them the five Artech critical assemblies. | See [GeneXus 18 U16 build 189647](#genexus-18-u16-build-189647). |
| `18.0.16.189647+wwp16.2.1.8463` | The complete-bundle manifest `config/events-u16-wwp16.2.1-189647-audit.json` (452 files): build 189647 with the later WorkWithPlus release that replaced 16.2.0.8386 on it; the 444 files of the SDK and the other packages are those of the 189647 manifest, the 8 files of the WorkWithPlus package are the new release. | See [Build 189647 with WorkWithPlus 16.2.1.8463](#genexus-18-u16-build-189647-with-workwithplus-16218463). |
| `18.0.16.189647+wwp16.2.2.8473` | The complete-bundle manifest `config/events-u16-wwp16.2.2-189647-audit.json` (452 files): build 189647 with the WorkWithPlus release that replaced 16.2.1.8463 on it; again the 444 files of the SDK and the other packages are those of the 189647 manifest and the 8 files of the WorkWithPlus package are the new release. | See [Build 189647 with WorkWithPlus 16.2.2.8473](#genexus-18-u16-build-189647-with-workwithplus-16228473). |
| `18.0.11.54344+wwp16.1.2.8167` | The complete-bundle manifest `config/events-u11-wwp16.1-audit.json` (459 files). | A synthetic WebPanel in a Knowledge Base without pattern instances, 2026-10-28; scoped, see [Scope of a native proof](#scope-of-a-native-proof). |
| `18.0.10.184260` (no WorkWithPlus) | The complete-bundle manifest `config/events-u10-audit.json` (372 files), selected by the hash of `Artech.Architecture.Common` because the installation has no WorkWithPlus package. | A synthetic WebPanel in a Knowledge Base without pattern instances, 2026-11-06; scoped, see [Scope of a native proof](#scope-of-a-native-proof). |

An installation of another update level (for example GeneXus 18 U12), or one with
another WorkWithPlus, is refused with `SdkBundleNotAudited` whatever the pins say,
because the audit is of the whole loaded bundle, not of a version string. The same
holds for another build of an audited update level that has no manifest of its own
(a GeneXus 18 U16 build other than the five above): when its WorkWithPlus is one that was
audited, the refusal is `SdkBundleAuditFailed` and names the bundles audited with that
WorkWithPlus. Each build is audited and proven on its own; one manifest per build, and a
hotfix build that is not listed stays refused until it has its own. An installation without
the WorkWithPlus package keeps the earlier partial recognition (builds 189550 and 189595
only); no U16 manifest covers it. Making
another bundle eligible takes the same audit these had: inspection of the installed
assemblies, their save callbacks and pattern handlers, and native proofs in a
disposable Knowledge Base (rollback, unchanged sibling parts and objects, no
implicit operation).

### Complete-bundle manifests

When the WorkWithPlus package is loaded, `EventsBundleAudits` audits the bundle as a
whole. It picks the manifest by the exact bytes of the loaded
`DVelop.Patterns.WorkWithPlus` and, because one WorkWithPlus release is installed on
more than one build of the SDK (the five audited U16 builds carry the same one, byte
for byte), by the exact bytes of `Artech.Architecture.Common` among the manifests that
carry that WorkWithPlus: a core that none of them audited selects nothing and the
refusal names the bundles that were audited with that WorkWithPlus. Nothing else
selects a manifest, no two manifests share an SDK core, and a mixture of two bundles
matches none. An installation without WorkWithPlus is audited the same way
when a manifest was made without it: the exact bytes of `Artech.Architecture.Common`
select that manifest. Selecting is never authorizing: the chosen manifest still has
to verify, in this order:

1. the copy of the manifest distributed beside the Worker is byte-identical to the
   one embedded in the Worker (editing the distributed copy authorizes nothing; a
   missing or unreadable copy is a refusal of its own);
2. every file the manifest lists exists inside the SDK installation (a path that
   escapes it is refused) and has the SHA-256 of the manifest;
3. every loaded `Artech.`, `GeneXus.` or `DVelop.` assembly is listed, with the same
   name and hash; the unknown ones are all named in one refusal, so a single run
   shows the whole gap;
4. the nine critical assemblies match the manifest, which `MatchAuditedBuild` then
   reports as the audited build.

Any failure is `SdkBundleAuditFailed`, with a message that names what did not match.
A manifest records the file list, the nine critical assemblies, the save API and the
APIs the save must not call, what the IL review of the save hooks found
(`runtimeInspection`) and a `nativeVerification` section. While
`nativeVerification.status` is `pending` only its `syntheticObject` may be saved and
every other object is refused as `SdkBundleAuditFailed`; `verified` is recorded
together with the digest of the native proof (`proofEvidenceSha256`).

`scripts/new-events-bundle-audit-manifest.ps1` generates a manifest from an
installation. It only reads and hashes files (it never opens a Knowledge Base or
loads an assembly), and what it generates authorizes nothing until the native proof
is recorded. A Worker hard reload copies the manifests beside the swapped Worker.

### Scope of a native proof

`nativeVerification.scope` states the condition on the Knowledge Base under which a
proof holds. The U16 manifest has none: its proof covers a WebPanel with a persisted
WorkWithPlus host. The U11 and U10 manifests declare `kb-without-pattern-instances`: each
proof is for a Knowledge Base with no pattern instance at all (WorkWithPlus or any
other pattern), where the save hooks of the pattern packages have nothing to apply.
The SDK loads the WorkWithPlus package of every installation that has it, whether or
not the Knowledge Base uses it, and that is why the loaded bundle is audited at all.

After the bundle itself verifies, the Worker counts the `PatternInstance` objects of
the whole model (by class and, independently, by type name; never a sample) and
refuses the save as `PatternInstancesNotVerified` when there is any, or when the
count cannot be made. It fails closed, applies while the status is `pending` too,
and a scope the Worker does not know is refused the same way.

The U11 proof saved the Events part of a synthetic WebPanel through the protected
pipeline in a Knowledge Base without pattern instances (the Worker counted zero):
preview without mutation, stale token refused, asynchronous save with a complete
receipt (object saved, part persisted, other parts and the metadata of other objects
intact, no implicit operation, revision advanced by exactly one), fresh reread,
Worker restart, idempotent save, syntax-error rollback, a queue with one winner and
one `VersionConflict`, and the refusal of any other object while the proof was
pending. The synthetic objects were removed and the Knowledge Base ended with the
same object count. The sanitized result (only each check's name and whether it
passed) is [`evidence/events-u11-wwp16.1-native-proof.json`](evidence/events-u11-wwp16.1-native-proof.json);
its SHA-256 is the manifest's `proofEvidenceSha256`. Not covered: a persisted
WorkWithPlus host, a Knowledge Base that has pattern instances (refused, and covered
by unit tests only), other object types and parts, and other update levels.

The U10 proof (`EventsBundleNativeProofLiveTests`, GeneXus 18 U10 without
WorkWithPlus) ran the same checks on a synthetic WebPanel in a disposable Knowledge
Base without pattern instances: 27 checks, none failed, among them the asynchronous
save whose result is consulted through `genexus_lifecycle`, the preservation of the
Rules and Variables parts after the save, the restart and the queue, and the refusal
of a second WebPanel while the bundle was pending. Its sanitized result is
[`evidence/events-u10-native-proof.json`](evidence/events-u10-native-proof.json); its
SHA-256 is the U10 manifest's `proofEvidenceSha256`. It does not cover a Knowledge Base
with pattern instances (refused), other object types and parts, or an installation
with WorkWithPlus, which selects no U10 manifest.

### GeneXus 18 U16 build 189647

GeneXus 18 U16 build 189647 carries the same WorkWithPlus 16.2.0.8386 as build 189595, byte for byte, but 426 of the 452 files of
the audited bundle differ (every build recompiles every assembly), so the 189595 manifest stopped verifying and the isolated save
was refused with `SdkBundleAuditFailed` on every Knowledge Base of that build. The build is audited as a bundle of its own,
`config/events-u16-wwp16.2-189647-audit.json` (452 files, the same nine critical assemblies), and the registry picks it by the exact
bytes of `Artech.Architecture.Common` (see [Complete-bundle manifests](#complete-bundle-manifests)).

What was compared, without opening a Knowledge Base. The control is the audited 189595 bundle itself, rebuilt from the vendor's installation
archive of that build (extracted to a scratch folder and completed with the files of the installed WorkWithPlus package): all 452 files of
its manifest match their hashes there (444 come from the archive; the other 8 are WorkWithPlus files, which the archive does not carry and
whose hashes are the same in every manifest). 49 assemblies were read with the read-only IL reader of the 189595
audit, in a variant that reads every type (164,846 methods): the nine critical ones, the 17 pattern-implementation and user-control
assemblies, and the 23 more that hold the subscribers of a Save topic (30 of the 223 code assemblies subscribe to one).
A method is compared by its IL with the metadata-token operands zeroed and by the text of what it refers to; the Artech assemblies are
obfuscated, so private names change in every build and a renamed method is paired by an identical body.

- The 236 save hooks (the methods a Save topic subscribes or that refer to `BeforeSave`, `AfterSave`, `SDPlus_Editor_Apply_On_Save`,
  `SkipApplyPattern` or `EventsSuspended`) are identical, by IL and by what they refer to, with no hook present in only one build. Among
  them is `Package.OnAfterSave` of the Patterns package, which tests `SkipApplyPattern` before it applies a pattern.
- The `EventSubscription` attributes of all 223 code assemblies of the manifests, read from the metadata without loading anything, are the
  same 524 on the same topics, assembly by assembly: no subscriber to a Save topic (or to any topic) appeared, vanished or moved.
- 161,810 of the 161,845 methods that kept their names are identical in IL and 2,813 were renamed with an identical body.
  `Artech.Packages.Patterns` (2,849 methods), `Artech.Common.Properties`, the 17 pattern and user-control assemblies, 22 of the 23
  subscriber assemblies and the four WorkWithPlus assemblies are identical.
- The 35 that are not: 27 static constructors and 6 helpers of the code obfuscator (its string-decryption key is derived from the module and
  changes in every build; on the decompiled sources of the 19 types of `Artech.Architecture.Common` and `Artech.Udm.Framework` every
  differing line is a call of the decryptor) and two Design System methods of `Artech.Genexus.Common`
  (`DesignSystemProperties.GetJsonValue` handles one more property type and `DesignStylesPart.GetFontReferences` changed). None takes part
  in an Events save, none is a save hook and no save hook refers directly to either.

The native proof (2026-11-13) used a disposable Knowledge Base that has a WorkWithPlus pattern instance and the pipeline of the U11 and
U10 proofs, with the manifest `pending` and two synthetic WebPanels that it removed at the end: preview without mutation, the other
WebPanel refused while pending, stale token refused, asynchronous save with a complete receipt (revision advanced by exactly one, other
parts and the metadata of other objects intact, no implicit operation), fresh reread, Worker restart, idempotent save, syntax-error
rollback, and a queue with one winner and one `VersionConflict`: 88 checks in three sets, none failed. The sanitized result is
[`evidence/events-u16-wwp16.2-189647-native-proof.json`](evidence/events-u16-wwp16.2-189647-native-proof.json); its SHA-256 is the
manifest's `proofEvidenceSha256`.

Not covered by this proof: a saved object that is itself a persisted WorkWithPlus host. The disposable Knowledge Base has no Design
System, so no host can be created in it. The 189595 proof covered one, and the save hooks and the WorkWithPlus bytes it relied on are
the ones found identical above; the manifest says so in `nativeVerification.notCovered`. The save also verifies, before the commit, that
no other part or object changed, and rolls back otherwise, so a host that behaved differently would surface as a refusal with the
transaction rolled back. The first save of a real host on this build is worth a preview and a look at the receipt.

### The other GeneXus 18 U16 builds

GeneXus 18 U16 shipped as an official release (build 189158) and as later builds (189513, 189552, 189595, 189647). The same WorkWithPlus
16.2.0.8386 package is installed on every one of them, byte for byte, and each build is a bundle of its own with a manifest of its own
(`config/events-u16-wwp16.2-189158-audit.json`, `-189513-` and `-189552-`, besides the 189595 and 189647 ones above): 452 files and the same
nine critical assemblies each. The five Artech critical assemblies of one build differ from those of every other build; the four WorkWithPlus
ones are the same. The registry picks the manifest by the exact bytes of `Artech.Architecture.Common`, as for 189647, and nothing was relaxed:
every listed file must match its SHA-256 and every loaded SDK assembly must be listed.

Each of the three manifests was generated from the vendor's installation archive of its build, extracted to a scratch folder outside the
installation and completed with the files of the installed WorkWithPlus package (`scripts/new-events-bundle-audit-manifest.ps1`, with the
189647 manifest as scope and template). Nothing was installed and the SDK installation was not touched.

What was compared, without opening a Knowledge Base: the same 49 assemblies, read with the same reader and compared with the same control
as for build 189647 (above). In all three builds every one of the 236 save hooks is identical, by IL and by what it refers to, with none
present in only one build; the 524 `EventSubscription` attributes of the 223 code assemblies are the same, assembly by assembly; and no
save hook refers directly to a method whose IL differs (checked on the references each hook resolves). The methods that differ in IL
against the control:

| Build | Methods that differ | What differs |
| :--- | :--- | :--- |
| 189552 | 33 | Only the 27 static constructors and 6 helpers of the code obfuscator (its string-decryption key changes in every build). |
| 189513 | 35 | The same 33, and `RunDotNetCore.NetAppStart` and `ShutdownNetCoreProcess` of `Artech.Packages.GenexusBL` (the launcher of the generated application). |
| 189158 | 104 | The same 33, and 71 methods outside the save path: `Artech.Genexus.Common` (the user-controls container, the object-interface helper, two Design System methods and one OpenAPI method), the REST service generator of `Artech.Packages.RestServiceDL.Generator` (31), `Artech.Gxpm.BL` (2), `RunDotNetCore` (2) and the TeamDev client (3). |

The native proof (2026-11-13) is the one of build 189647, run once per build with the Worker loading the SDK of that build from the extracted
copy, the manifest `pending` and two synthetic WebPanels removed at the end: 88 checks in three sets, none failed, on each of the three
builds. The sanitized results are
[`evidence/events-u16-wwp16.2-189158-native-proof.json`](evidence/events-u16-wwp16.2-189158-native-proof.json),
[`evidence/events-u16-wwp16.2-189513-native-proof.json`](evidence/events-u16-wwp16.2-189513-native-proof.json) and
[`evidence/events-u16-wwp16.2-189552-native-proof.json`](evidence/events-u16-wwp16.2-189552-native-proof.json); the SHA-256 of each is the
`proofEvidenceSha256` of its manifest. The first run on build 189513 failed one check of the concurrency scenario: the first of the two
queued saves stopped at the baseline-capture phase with `ObjectSaveIncomplete` (`Object not found by GUID`) instead of the second being
refused with `VersionConflict`; nothing was written, the other save applied and the Knowledge Base ended unchanged. The second run on the
same build passed all 88 checks, and the scenario passed on the first run of the other builds, so the interruption looks like a timing
race of the Worker's queue after a restart and not a property of the build.

A negative control ran on the official build before it had a manifest: with the Worker on that SDK, the preview of an Events patch on an
existing WebPanel was refused with `SdkBundleAuditFailed`, naming the bundles audited with that WorkWithPlus, and nothing was written.

Not covered, as in 189647: a saved object that is itself a persisted WorkWithPlus host (the disposable Knowledge Base has no Design
System); the manifests say so in `nativeVerification.notCovered`. The bundle is a build together with that WorkWithPlus release: another
WorkWithPlus release, or a build that is not one of the five, is still refused.

### GeneXus 18 U16 build 189647 with WorkWithPlus 16.2.1.8463

WorkWithPlus 16.2.1.8463 replaced 16.2.0.8386 on an installation of build 189647: the 8 files of the WorkWithPlus package changed (four
assemblies and the culture satellites of two of them) and the other 444 files of the audited bundle did not. The 189647 manifest no longer
described that installation, so the isolated Events save was refused with `SdkBundleNotAudited` until this bundle was audited. The bundle is a
build together with a WorkWithPlus release, so the new manifest `config/events-u16-wwp16.2.1-189647-audit.json` (452 files, the same nine
critical assemblies) is registered next to the 189647 manifest of the earlier release. The registry tells them apart by the exact bytes of
`DVelop.Patterns.WorkWithPlus` and then of `Artech.Architecture.Common`, as it does for builds that share a release; the SDK core is now the same
for two bundles, so the invariant became "no two bundles that carry the same WorkWithPlus share it". Nothing was relaxed: every listed file
must match its SHA-256, every loaded SDK assembly must be listed, and a mixture of the two releases is never matched as an audited build.

What was compared, without opening a Knowledge Base: the 26 assemblies the 189647 audit read for the nine critical assemblies and for the 17
pattern and user-control assemblies, read again from the installed bundle with the same reader and compared with the reading of the earlier
bundle; the 23 more assemblies that hold Save-topic subscribers are byte for byte the ones that audit read. The 22 Artech and GeneXus assemblies
among the 26 are identical to the earlier bundle, method by method (80,472 methods, none left unpaired). The four WorkWithPlus assemblies are not,
and the audit says what differs rather than calling it identical (`runtimeInspection` of the manifest):

- `AutoLinkGeneratorEventSubscriptions.BeforeSaveKBObject`, the handler of `event://KnowledgeBase/BeforeSaveKBObject`, gained six instructions at
  its start: a call that takes the cancelable event arguments and a return when they report `Cancel`. The other 454 instructions are identical apart
  from obfuscated names and the assembly version embedded in one type reference. The called helper compares the type of the saved object with a GUID
  constant defined in the WorkWithPlus assembly itself and skips the rest of its body for any other type; for that type it validates the pattern
  settings and reports "The WorkWithPlus template ... has validation errors", so its purpose is to refuse the save of an invalid WorkWithPlus template.
  Its body is control-flow flattened and was not recovered line by line.
- Six save-related methods exist under a name in only one of the two releases and have no body twin: the pattern-instance `BeforeSaveObjects` and
  `AfterSaveObjects` callbacks of WorkWithPlus (two in each release, rewritten under new obfuscated names with differently flattened control flow,
  so their equality cannot be established statically) and the WWPPackages document hooks (IDE only, excluded from native object saves by
  `eventSubscribers`). The first four run when a pattern instance is applied, which the isolated save does not do, so the native proof does not run
  them: the audit of the next release established it (below), and the `runtimeInspection` of this manifest, which says the proof covers them, was
  left as audited.
- 51 more paired methods differ in IL (52 in all with the handler above), all in WorkWithPlus code: constructors and static constructors (one of
  them, in `EventsBlocksElement`, counts as a hook by the audit's definition but is not a handler), HTML preview builders, template initializers
  and the `AfterDeleteKBObject` and `BeforeDeleteKBObject` handlers of the same subscriber class. None of them is subscribed to a Save topic.
- The 65 `EventSubscription` attributes of the 26 assemblies are the same on the same 36 topics (the handler names of seven of them, on lock,
  commit and open topics, are obfuscated names that changed), and the 524 subscriptions of the 223 code assemblies are the same, assembly by assembly.

Static comparison says little about obfuscated, control-flow-flattened WorkWithPlus code, which is why this bundle leans on its native proof more
than the builds that carry the same WorkWithPlus bytes as their control. The proof (2026-11-23) is the 88-check scenario of the other builds, run
against the installed bundle itself (the Worker verified all 452 files of the manifest) with the manifest `pending` and two synthetic WebPanels
removed at the end, in the disposable Knowledge Base that has pattern instances: no check failed. The sanitized result is
[`evidence/events-u16-wwp16.2.1-189647-native-proof.json`](evidence/events-u16-wwp16.2.1-189647-native-proof.json); its SHA-256 is the
`proofEvidenceSha256` of the manifest. The first run failed one check that was out of date, not the bundle: it still looked for the pin evidence
field `hubProfileRevision`, which the code replaced with `profileRevision` (the revision of the native configuration file); the case was updated
to the current contract and the second run passed all 88.

Not covered: a saved object that is itself a persisted WorkWithPlus host (the disposable Knowledge Base has no Design System), and the save of a
WorkWithPlus template or of a persisted WorkWithPlus instance object, which the changed WorkWithPlus save code acts on; the manifest says so in
`nativeVerification.notCovered`. The first protected save of such an object on this release is worth a preview and a look at the receipt.

### GeneXus 18 U16 build 189647 with WorkWithPlus 16.2.2.8473

WorkWithPlus 16.2.2.8473 replaced 16.2.1.8463 on an installation of build 189647: again the 8 files of the WorkWithPlus package changed and the
other 444 files of the audited bundle did not, so no manifest described that installation and the isolated Events save was refused with
`SdkBundleNotAudited` until this bundle was audited. A control with a Worker built before the manifest existed confirmed it on that installation:
the preview of an Events patch on an existing WebPanel reported `SdkBundleNotAudited` as its only blocker and wrote nothing. The new manifest
`config/events-u16-wwp16.2.2-189647-audit.json` (452 files, the same nine critical assemblies) is the third one of that SDK build. The registry
tells the three apart by the exact bytes of `DVelop.Patterns.WorkWithPlus`, and a mixture of any two releases is never matched as an audited build.

What was compared, without opening a Knowledge Base: the same 26 assemblies, read again from the installed bundle with the same reader and compared
with the reading of the bundle with 16.2.1.8463, the latest audited one. The 22 Artech and GeneXus assemblies among them are identical method by
method (80,472 methods, none left unpaired). For the four WorkWithPlus assemblies, `runtimeInspection` of the manifest says what differs:

- Every method that a Save topic subscribes is identical in IL to the one of the earlier release: the 16 subscribers of the 26 assemblies, five of
  them in WorkWithPlus (`AutoLinkGeneratorEventSubscriptions.BeforeSaveKBObject`, `AfterSaveKBObject`, `BeforeSaveModel`, `AfterSaveKBModel` and
  `UIDocumentEvents_BeforeSaveDocument`). Release 16.2.1.8463 had changed `BeforeSaveKBObject`; this one changed no save handler. The 65
  `EventSubscription` attributes of the 26 assemblies are the same on the same 36 topics (the handler names of seven of them, on lock, commit and open
  topics, are obfuscated names that changed), and the 524 subscriptions of the 223 code assemblies are the same, assembly by assembly.
- Of the 84 save-related methods found under the same name in both releases, 83 are identical in IL; the other is the static constructor of
  `EventsBlocksElement`, which assigns the same seven literals to the same seven static fields in another order. Six exist under a name in only one
  release: the pattern-instance `BeforeSaveObjects` and `AfterSaveObjects` callbacks of WorkWithPlus (two in each release) and the WWPPackages document
  hook (one in each; IDE only, excluded from native object saves by `eventSubscribers`). Each of them refers to exactly what its counterpart refers to
  (the same calls, fields, types and literals) with another control-flow shape, so their equality instruction by instruction cannot be established
  statically. Across the 452 files of the bundle only the pattern engine calls the two callbacks (the other files that name them are the pattern
  packages that override them), from `PatternEngine.SaveInstanceObjects`, which only `PatternEngine.ApplyPattern` reaches: they run when a pattern
  instance is applied, which the isolated save does not do.
- 53 methods paired by name differ in IL, all in WorkWithPlus code. 41 of them refer to exactly the same things in both releases: the obfuscator
  flattened them differently. The other 12 are what the release changed in named code: the report text measurement (`LayoutHelper.GetTextHeight`,
  `GetTextWidth` and three more, and `GetItemHeight` of three print-block elements, now take the WorkWithPlus settings) and two new settings
  (`ReportTextMeasurement` in `SettingsTemplateElement`, `GxAppKit` in `SettingsSGTemplateElement`). None of the 53 is subscribed to an event topic.
- 10,072 methods of the earlier release and 10,119 of this one exist under a name the other does not have, because obfuscated private names change with
  every release. All but 72 and 119 of them pair by an identical body or by what they refer to. Followed statically from the save handlers (an upper
  bound that ignores their early returns by object type), `BeforeSaveKBObject` reaches 864 WorkWithPlus methods, 7 of them with no counterpart (the
  settings model), and `AfterSaveKBObject` reaches 7,364, 51 of them with no counterpart (report text measurement, creation of standard and user
  actions, the settings model): code that acts on WorkWithPlus templates and pattern instances.

The proof (2026-12-04) is the same 88-check scenario, run against the installed bundle itself (the Worker verified all 452 files of the manifest and
the 112 SDK and package assemblies it had loaded) with the manifest `pending` and two synthetic WebPanels removed at the end, in the disposable
Knowledge Base that has pattern instances: no check failed, in two consecutive runs. The sanitized result of the first run is
[`evidence/events-u16-wwp16.2.2-189647-native-proof.json`](evidence/events-u16-wwp16.2.2-189647-native-proof.json); its SHA-256 is the
`proofEvidenceSha256` of the manifest.

Not covered, as for 16.2.1.8463: a saved object that is itself a persisted WorkWithPlus host (the disposable Knowledge Base has no Design System),
the save of a WorkWithPlus template or of a persisted WorkWithPlus instance object, and the pattern-instance callbacks, which the proof does not run;
the manifest says so in `nativeVerification.notCovered`. The first protected save of such an object on this release is worth a preview and a look at
the receipt.

## Applied versus pending configuration

The pins are process environment variables: the Gateway forwards its own `GXMCP_*`
environment to the Worker, so they are whatever the process that launched the
Gateway declared (for example the `env` block of an MCP client's server entry). An
edit of that entry therefore reaches a Worker only through a Gateway started after
the edit. The isolation report says what the Worker actually has, without reading
the process environment:

- `objectSaveIsolation.effectivePins` (or the same field of the refusal) is what
  the Worker has: `variables` says `absent`, `blank` or `present` per pin, `kbIdentity`
  is a one-way hash of the pinned KB path (the path itself is never reported) and
  `version` is the pinned version name, to compare with `genexus_kb_version action=list`.
- `profileRevision` is a different fact: the revision of the Gateway configuration
  file (`profileRevisionSource: native-config`), not of the entry that declared
  the pins. Adding a pin to that entry does not change it.

A refusal that reports `absent` for a pin the owner has already written means the
Gateway predates the edit: restart it, with no operation in flight, and repeat the
preview.

## Failure diagnostics

A failed isolated save returns `ObjectSaveIncomplete` (or
`ObjectSaveIsolationUnverified` before any write). Besides the persistence
evidence (`objectSaved`, `partPersisted`, `transactionRolledBack`,
`rollbackVerified`, `persistenceUncertain`), the receipt answers where and why:

| Field | Meaning |
| :--- | :--- |
| `savePhase` | The stage the save stopped at. Frozen at the failure; `completed` on success. |
| `verificationPhase` | The stage reached by the verification that follows a rollback, when a failure came first. |
| `exceptionType` | Full type name of the exception. |
| `innerMessages[]`, `innerExceptionTypes[]` | The inner exception chain (at most 5), sanitized. |
| `diagnostics[]` | The error-severity SDK messages a caller fixes: `code` (for example `src0294`), `message`, `object`, `part`, `rawLine`, `column`. The position is the SDK's own, unconverted: `rawLine` was 1-based on the Events text of a plain WebPanel (calls on lines 2, 3 and 4 reported 2, 3 and 4) and the IDE showed a negative value (`-1657`) for a Pattern-generated source, so it is not necessarily a line of the Events text. There is deliberately no normalized `line`. `locatedIn` (and `locatedInObjectId`) is the SDK's own name for the object that owns the position, e.g. `Web Panel 'Name'`; when it differs from `object`, the error is located in something other than the saved object. |
| `sdkMessages[]` | Every SDK message (warnings included) with `code`, `part`, `rawLine`, `column`, `severity`, `message`, read before the rollback. At most 25; `sdkMessagesTruncated` says more existed. |
| `sourceValidationErrors[]` | The error-severity SDK messages on the Events part. |
| `originalError` | The exception's own message, kept when the reported message replaced a bare `Erro`. |
| `sdkMessagesError` | Why the SDK messages could not be read, when they could not. |
| `verificationFailure` | A second failure while verifying after the rollback; it never overwrites the first. |
| `saveFailureMessage` | The save failure's message, when an interruption replaced it as `message`. |

`savePhase` values, in order: `preflight`, `fresh-read`, `version-conflict-check`,
`baseline-capture` (snapshot, whole-KB inventory, transaction start),
`transaction-fresh-read`, `target-recheck`, `source-assignment`, `part-save`
(pattern isolation set-up and `eventsPart.Save()`), `object-save` (the complete
`KBObject.Save` and the isolation teardown), `pre-commit-verification`, `commit`,
`post-commit-reread`, `post-commit-verification`, `completed`.

Where the SDK keeps the messages: the part save throws a
`ValidationException` whose `Message` is the bare `Erro` and whose `Output` holds
the validation errors, one per offending call, with code and position (verified on
a disposable U16 Knowledge Base with three calls to a function that does not exist
on numeric SDT members: three `src0294` diagnostics at lines 2, 3 and 4, column 16,
while `Messages` of the parts and of the object stayed empty). The receipt reads
that `Output` (and `FullMessage` when it cannot be enumerated) as well as the
`Messages` of the object and its parts. Messages that come from the exception of
the part save are attributed to the `Events` part; from any later stage, to the
object.

A failed pre-commit check names what moved instead of a bare mismatch: the Events
source differs from the request, other parts changed (with their names), other
objects changed, or the placement changed. Saving a Work With pattern-generated
WebPanel whose `Rules` is a single newline, for example, is refused there because
the SDK rewrites that part to empty during the object save (`other parts of the
object changed (Rules)`); the transaction is rolled back and nothing persists.

The message names the stage and prefers the SDK's own text over a bare `Erro`
(the same `WritePolicy.PreferDetailedMessage` the normal write path uses), then an
informative inner exception; it lists up to three errors as `code: text (line N,
column M)` and counts the rest. With nothing readable, it says the SDK raised a
generic error and where to look. Every string is sanitized: local paths, credentials, tokens,
connection-string parts and raw GeneXus source are redacted, text is single-line
and bounded to 500 characters. None of this changes what the save does or how it
rolls back.

### Failure-path evidence

The failure path was exercised against the real SDK (GeneXus 18 U16, 18.0.16.189595)
on a disposable Knowledge Base, with synthetic objects only and no Specify,
Generate or Build, for three kinds of WebPanel: a plain one, one hosting a
WorkWithPlus instance, and one whose Events the Work With pattern generated. Each
run read a baseline (parts, variables, properties, version token), previewed the
patch, ran the real isolated save with three calls to a function that does not
exist on numeric SDT members, tried the same patch with an outdated `baseVersion`,
and read everything again.

- The preview passed in all three (`patchMatch`, `isolationEligible`;
  `semanticValidation.performed=false`): it cannot see the rejection.
- The real save failed at `part-save` with three `src0294` diagnostics (position and
  owner as the SDK reports them), `saved=false`, `persisted=false`,
  `rollbackVerified=true`, `implicitOperations=[]`.
- The outdated token was refused (`VersionConflict`) before any save was attempted.
- Afterwards the version tokens, the Events text, the variables and the properties
  hashed identically to the baseline; no invalid source persisted.
- A syntax error in the pattern-generated Events was rejected at `part-save` too
  (eleven `src0102`/`src0051` diagnostics), so the SDK validates that source at save.

Not reproduced: the negative `rawLine` (`-1657`, "by WorkWithPlus") a user saw in the
IDE. It needs a source generated by a WorkWithPlus instance, which cannot be created
headless; the receipt passes whatever the SDK reports (unit-tested with `-1657`).
The installation used for these runs carries a WorkWithPlus build different from the
audited one, which the isolation correctly refuses, so those runs used a throw-away
Worker with that single hash comparison relaxed. The shipped Worker was not changed.

## Edits by other processes while the save runs

The save proves that it wrote no object other than the target by comparing three whole-KB inventories: one before
the transaction opens, one inside it before the commit, and one after the commit. An entry is the object's version,
`LastUpdate`, placement, name and type. On a KB with tens of thousands of objects each inventory takes about a
minute (an estimate, not measured in this change), so a developer with the IDE open will often save another object while a protected save runs. That edit is
not an effect of the save, and it used to fail the operation with `ObjectSaveIncomplete` even though the Events
source had been written and read back.

An object that differs between two inventories is now judged by its SDK stamp against the **save window**:

- The SDK stamps an object when it saves it. The target's own new stamp, read right after the object save, was
  assigned by this Worker somewhere between its first write call and that read, so it fixes the offset between the
  SDK's clock and the Worker's. The window is the interval, in the SDK's clock, from the opening of the transaction
  to its closing, widened by that span and by a 2 s margin on both ends. The measured offset is also widened to the 5 s tolerance around the
  clock it matched (the SDK's UTC or the Worker's local clock), so an anchor stamped a little before the write span, or a
  small clock step inside it, cannot close the window before the writes of the save. Every write made with the same clock while
  the transaction is open carries a stamp inside it.
- The window is trusted only when the offset is one the Worker knows (its UTC clock or its local clock, within
  5 s). When the target's stamp did not advance, the persisted stamp differs from the one read after the object save,
  the timeline is inconsistent or the offset is unknown, the window is unavailable (`saveWindow.reason`) and no
  object is cleared: the save behaves exactly as it did before.

| Verdict | `reason` | When |
| :--- | :--- | :--- |
| `concurrent` | `BeforeSaveWindow`, `AfterSaveWindow` | The object exists in both inventories with the same placement, name and type, its version advanced by exactly one, its stamp advanced, and the new stamp lies before the window or, once the transaction has closed, after it. Another process wrote it. |
| `blocking` | `InsideSaveWindow` | The new stamp lies inside the window (while the transaction is open, anywhere after it opened). The save could have written it. |
| `blocking` | `VersionNotAdvancedByOne` | The version did not advance, or advanced by more than one: a second save, which may be the save's own, cannot be told apart. |
| `blocking` | `StampNotAdvanced` | The stamp did not move forward. |
| `blocking` | `MovedRenamedOrRetyped` | Placement, name or type changed. |
| `blocking` | `Created`, `Deleted` | The object appeared or disappeared. |
| `blocking` | `SaveWindowUnavailable` | The window is unavailable. |

A `concurrent` change does not fail the save. The receipt lists it in `concurrentChanges[]` (`guid`, `name`, `type`,
`change`, `verdict`, `reason`, `versionBefore`/`versionAfter`, `lastUpdateBefore`/`lastUpdateAfter` as the SDK
stamps them, `lastModifiedBy`), with `concurrentChangeCount` and `concurrentChangesTruncated` (at most 50 are
described). `saveWindow` says whether the window was calibrated (`from`, `to`, `seconds`, `stampClockOffsetSeconds`)
or why not (`reason`). The receipt also carries the stamps the window was made from: `anchorStampUtc` (the target's stamp after
the object save), `anchorKind` (the SDK's `DateTimeKind` for it, diagnostic only), `writeStartUtc`, `objectSavedUtc` and
`lastUpdateBeforeUtc`. An instant the save did not reach is omitted: a save that stopped before its object save has no
`objectSavedUtc` and no `anchorStampUtc`. `anchorMinusWriteStartSeconds` is the raw difference between the anchor and the start
of the write span. Where the SDK stamps the local wall clock labelled as UTC it is about ±10,800 seconds, which is that clock's
offset and not a misplaced anchor.

A `blocking` change fails the save as before: before the commit it rolls the transaction back (the stage is
`pre-commit-verification`), after the commit it leaves the Events source written. The receipt then names the
objects: `unexpectedChangedObjects` (GUIDs, as before) and `unexpectedChangedObjectDetails[]`. When only other
objects are in doubt, `writeVerifiedForTarget` is `true` (the Events source is committed and read back, the
other parts are intact, the revision advanced), `reasonCode` is `OtherObjectsChangedDuringSave`, `retrySafe` is
`false`, and the message says so in one line instead of the generic one. Do not repeat the edit; compare the listed
objects with the IDE.

A refusal before the commit rolls the transaction back, and when the other object's change belonged to the transaction
the rollback undoes it, so the inventory read afterwards shows nothing. The receipt therefore keeps what the pre-commit
inventory showed in fields the final verdict never rewrites: `preCommitUnexpectedChangedObjects` (GUIDs) and
`preCommitUnexpectedChangedObjectDetails[]` (the same members as `unexpectedChangedObjectDetails[]`, plus
`preCommitUnexpectedChangedObjectDetailsTruncated` when more than 50 were found). `unexpectedChangedObjects` and
`unexpectedChangedObjectDetails[]` describe the final inventory only: a refusal whose rollback was verified leaves
`unexpectedChangedObjects` empty, omits `unexpectedChangedObjectDetails[]`, and still names its cause in the `preCommit` ones. The default (terse) error projection keeps both sets.

`otherObjectMetadataIntact` now means that no object is blocking. `rollbackVerified` follows the same rule, so an
edit by another process outside the window no longer turns a verified rollback into an unverified one, once the save has
reached the object save. Before that the target has no stamp, no window exists (`saveWindow.reason` is `TargetNotSaved`),
and an edit of another object blocks the rollback as it did before. When the pre-commit check made the window unavailable
(see below) and the save was then rolled back, `saveWindow.reason` is that check's reason, so a rollback is never verified
through a window the check had refused.

Before the commit, the pre-commit window is also checked against the target's stamp as the open transaction reads it
after the object save (`freshStampAtPreCommit`, with its `freshStampAtPreCommitKind`; `freshStampError` replaces them when
the read failed). A reading equal to the save's own stamp keeps the window. A reading equal to the stamp the target carried
before the save decides nothing and keeps the window too. Any other reading, earlier as well as later than that stamp, is in
another representation of the clock than the save's stamp, and the pre-commit window becomes unavailable
(`preCommitSaveWindow.reason` is `PreCommitStampRepresentationMismatch`). A reading that failed makes it unavailable too
(`preCommitSaveWindow.reason` is `PreCommitStampNotRead`). In both cases an edit of another object blocks the save, and
nothing is cleared. If the save is then rolled back, `saveWindow.reason` carries the same reason. The receipt keeps
`preCommitSaveWindow`, with the anchor it was made from, and the changes another process made outside the window in
`preCommitConcurrentChanges`: at most 10 are described, `preCommitConcurrentChangeCount` is the full count, and
`preCommitConcurrentChangesTruncated` says when there were more. The full list is in `concurrentChanges`.

What does not change: the target checks (`baseVersion` and the in-transaction token, pins, audited bundle,
callbacks), the comparison of the target's other parts and placement, the explicit rollback, the single-writer gate,
and the fingerprint that decides whether an object differs.

Limits:

- The window covers the whole transaction, including the pre-commit inventory, which on a large KB is as long as any
  other. A save of another object inside that interval still fails the operation. The inventory taken inside the
  transaction is not proved to write nothing, so the window is not narrowed to the moments that write.
- Two saves of one object by the same developer (version +2) stay `blocking`, whoever made them.
- The stamps of other machines are compared with a window derived from this Worker's own write. Clock skew can keep
  an object `blocking`; it cannot clear one.
- The window rests on two facts about the SDK that the calibration checks only for the target: this process stamps
  every object it saves with the same clock, and it writes only while the transaction is open. A write the SDK made
  on its own after the transaction closed (a background task) would be taken for another process's.
- Metadata equality is still not byte equality: an independent writer that persists an object's parts without
  advancing its metadata is not detected, with or without this classification.
- A change of the local offset of one hour between a side effect and the target's stamp (for example a daylight-saving
  change on a machine whose local clock the SDK stamps) is not covered by the 5 s tolerance: such a side effect still
  reads as concurrent. This is a known limit, pinned by a test, and it is not fixed by this change.
- The window assumes that the SDK assigns the target's stamp during the save, between the first write call and the read
  after the object save. A stamp assigned earlier is covered only by the 5 s tolerance around the matched clock.
- A step of the Worker's clock inside the save, larger than that tolerance, can leave one of the save's own writes outside
  the window; a smaller step is covered.
- The pre-commit stamp check (`freshStampAtPreCommit`) was not measured on U11 or U12, where the reading inside the
  transaction may use another representation. The check fails closed: a save with another object's concurrent edit, which
  would have committed and listed that edit in `concurrentChanges`, is refused and rolled back if the representations
  differ. On the first real save on those versions, compare `freshStampAtPreCommit` with `preCommitSaveWindow.anchorStampUtc`.

## SDK audit and limitations

The original static inspection of GeneXus 18 U16's
`Artech.Packages.Patterns.Package.OnAfterSave` shows an
`AfterSaveKBObject` subscription that can call `ApplyPattern` for an object's
pattern items. It honors `SkipApplyPattern`, but this is not proof that other
installed packages honor the flag. WorkWithPlus has its own save event
subscriptions, with dependencies whose protected implementations could not
be fully inspected. That audit did not identify a global suppression contract.
The subsequent candidate uses the public `EventsService.Events.EventsSuspended`
switch, validates dispatch suppression dynamically, and also audits direct
entity callbacks that this broker switch cannot suppress.

The existing Events object-save path calls SDK persistence methods; omitting
an explicit Apply invocation does not disable these event subscriptions.
Sibling-part snapshots compare only the edited object's other parts. They
do not prove unchanged dependent objects or absence of generated artifacts,
and cannot retrospectively prevent forbidden operations.

The static audit opened no KB and changed no installed binaries or profiles.
Offline routing/receipt/guard tests validate refusal and preview behavior;
they do not prove real SDK isolation. Actual isolated persistence, independent
writer conflict tests, fresh SDK read-back and dependent-object/operation
audits remain pending an authorized disposable KB and a supported event
isolation mechanism. The existing optimistic token checks are retained;
this change makes no new atomic cross-process concurrency guarantee.

## Example: request complete persistence without accepting part-only success

Use a dedicated profile with the destination pins described in
[write-destination-pin.md](write-destination-pin.md). Read Events first and
choose an exact, unique anchor outside generated pattern blocks. The example
uses synthetic object/control names; it is not a live-KB test.

```javascript
native_genexus_read({name: "SampleModule.SamplePanel", type: "WebPanel",
  part: "Events", limit: 0})
native_genexus_edit({name: "SampleModule.SamplePanel", type: "WebPanel",
  part: "Events", mode: "patch", operation: "Replace",
  context: "// account caption anchor", expectedCount: 1,
  content: "// account caption anchor\nAccountMenu.Caption = &DisplayName",
  baseVersion: "<read-versionToken>", requireObjectSave: true,
  dryRun: true, autoDeclareVariables: false, rollbackOnFailure: false})
```

The same request in the abbreviated form, which is the one to prefer:

```javascript
native_genexus_edit({name: "SampleModule.SamplePanel", type: "WebPanel",
  part: "Events", mode: "patch", expectedCount: 1,
  patch: {find: "// account caption anchor",
          replace: "// account caption anchor\nAccountMenu.Caption = &DisplayName"},
  baseVersion: "<read-versionToken>", requireObjectSave: true, dryRun: true})
```

What makes the arguments valid, and what is refused rather than adapted:

- `requireObjectSave` takes `mode: "patch"` with `part: "Events"` (or full `Source`).
  Full `Events` is refused with `RequireObjectSaveUnsupportedMode` and other
  parts with `RequireObjectSaveUnsupportedPart`. That is a documented contract,
  not a GeneXus syntax error, and nothing falls back to another mode.
- `baseVersion` (alias `expectedVersion`) is the `versionToken` of a fresh read
  of that part, and is required for a real write. A preview without it reports
  `canApply: false`; a stale one is refused with `VersionConflict`; two aliases
  that disagree are refused with `VersionAliasesConflict` before dispatch.
- A line break in `find`, `replace` or `content` must reach the MCP as a real
  line break (the JSON escape `\n` inside the string). A doubled backslash is
  stored as the two characters backslash and `n`, and the MCP does not convert it.
- `expectedCount` makes zero or several matches a refusal instead of a guess.

An ineligible preview returns `canApply: false`, `applyBlockers[]` and
`writeBlocker: ObjectSaveIsolationUnverified`.
Repeating an ineligible patch with `dryRun:false` returns that error before
writing, with `writeAttempted:false`, `partPersisted:false`, and
`objectSaved:false`. An eligible candidate must still pass the checks at the
actual save boundary and the mandatory post-save verification.
Do not remove `requireObjectSave` or retry the request through another write
mode to bypass it. Live integration evidence for the candidate remains pending.
No build or pattern application is requested
by these example arguments.

## Offline validation

- Full Worker U16 suite: 2,476 passed, four integration tests skipped.
- Full Gateway suite: 1,560 passed, 13 integration tests skipped.
- U11/U12: Worker builds passed and 56 focused tests passed per SDK,
  including 36 destination-guard cases (dispatcher tests are in the same class).
- The pre-existing SDK fingerprint manifest accepts U10 only; installed-SDK
  offline tests used `GxMcpSkipSdkValidation=true` without changing the
  manifest. Distribution compatibility was not validated.

No integration fixture was opened. These results establish routing, refusal,
receipt classification and destination checks under test, not successful SDK
object persistence or its side effects.
