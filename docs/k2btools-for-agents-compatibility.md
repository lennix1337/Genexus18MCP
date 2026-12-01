# K2BTools for Agents: compatibility with Genexus18MCP (issue #1130)

This is an integration assessment, **not** a claim that the K2BTools Business
Logic (BL) package can run inside Genexus18MCP. K2BTools ships a vendor BL
package for the **GeneXus for Agents** server and separate assistant skills;
neither is bundled here. Installing the vendor package into the GeneXus IDE
does not make its BL functions part of the Genexus18MCP tool contract.

## Vendor prerequisites and coverage

K2BTools announced [for-Agents integration version 0.2.0](https://web.k2btools.com/en/blogs/the-entire-k2btools-web-suite-now-works-with-genexus-for-agents)
on 2026-10-02. Its supported pattern families are `K2BEntityServices`,
`K2BPrompt`, `K2BTrnForm` and `K2BMenu`. The documented prerequisites are
GeneXus 18 Upgrade 12 or later, K2BTools 16, GeneXus for Agents and a coding
assistant; the vendor BL package and skills are installed separately.

The local verification environment available while preparing this assessment
had GeneXus 18 patterns `Conversational`, `Dashboard`, `QueryDashboard`,
`WorkWith` and `WorkWithDevices`, but **no K2B pattern manifest** under
`Packages/Patterns` at inspection time. Thus none of the vendor-specific
operations below has a successful K2BTools 16 live test in this PR.

## Existing MCP coverage

| Desired operation | Existing Genexus18MCP route | Current boundary |
| --- | --- | --- |
| Discover installed patterns | `PatternRegistry` reads the selected GeneXus installation's `Packages/Patterns/*/*.Pattern` manifests; `genexus_apply_pattern mode=diagnose` returns capability/preflight findings | A manifest identifies a pattern, not a licensed BL operation or a verified regeneration path |
| Inspect an instance | `genexus_read` with the exact instance name and `part=PatternInstance`, or inspect its parent when the instance is unambiguous | K2B WebPanel **Designer** is embedded in a WebForm, not a `PatternInstance` |
| Change one existing pattern property | `genexus_edit part=PatternInstance mode=patch` with an exact `context`/`content`, `dryRun` first, then a `baseVersion` from a complete read | Raw XML edits allow bounded property and selected leaf operations; template/identity metadata, nested containers and arbitrary vendor actions are refused |
| Apply a pattern for the first time | `genexus_apply_pattern` with an installed pattern name or GUID, `mode=diagnose` first | Generic first apply is enabled for eligible parent types, but K2BTools 16 behavior has **not** been tested; parentless patterns must use their vendor flow |
| Reapply/regenerate derived objects | Inspect `derivedObjectRegeneration` after saving the instance; verify the generated objects independently | Generic `genexus_apply_pattern reapply=true` is deliberately unsupported: prior SDK tests saved instances without regenerating derived objects. Use GeneXus IDE for reliable reapplication until a K2B-specific route is verified |
| Edit an active K2B WebPanel Designer | Optional `genexus_k2b_designer` named-pipe bridge to an **active IDE** designer | Existing extension was implemented/tested for GeneXus 17 with installed K2B; it is not a verified GX18/K2BTools 16 integration |
| K2BTools `k2btools-ui` skill / vendor BL functions | No direct Genexus18MCP equivalent is declared | The vendor's BL API and skill contracts must be inspected **from a licensed installation** before an adapter can be specified |

The raw pattern edit contract is documented in
[pattern-xml-property-edits.md](pattern-xml-property-edits.md); the IDE bridge
has separate setup instructions in [k2b-ide-bridge.md](k2b-ide-bridge.md).
Do not route K2B instance writes through the typed `genexus_wwp` operations:
those operations specifically implement WorkWithPlus semantics.

## Reproducible acceptance flow with a licensed installation

Use a disposable Knowledge Base (`C:\KBs\*teste*`) with GeneXus 18 U12+ and
K2BTools 16. Record exact installed versions, the pattern manifest name/ID,
the selected MCP driver, the object GUID, and whether the IDE is open. Disable
Cloud/deployment and keep a snapshot of the chosen instance and derived forms.

1. Verify the chosen manifest exists at
   `<GX_PATH>\Packages\Patterns\<PatternName>\<PatternName>.Pattern`, then
   call `genexus_apply_pattern` with `name=<parent>`,
   `pattern=K2BEntityServices`, `mode=diagnose`. Record `availablePatterns`,
   supported routes and refusal codes. A discovered manifest is **not** a
   successful apply test.
2. `genexus_read` the **instance's exact name** with
   `part=PatternInstance`, `limit=0`, `refresh=true`. Record its `versionToken`
   and an existing property line that the pattern actually exposes. Read
   each derived object separately (`WebForm`/`Events` as applicable) and save
   its content/hash, not only the version token.
3. Call `genexus_edit` with `part=PatternInstance`, `mode=patch`, an exact
   `context` and a one-property `content` replacement, `dryRun=true`. Check
   the preview's `canApply`/`applyBlockers`. Never use a guessed property name.
4. Apply the same edit with `dryRun=false`, `baseVersion=<step 2 token>` and
   `confirm=true` if the preview was eligible. Re-read the instance with
   `refresh=true` and verify the changed property independently. Inspect
   `persistenceState`, `derivedObjectRegeneration` and any errors.
5. Re-read the **generated objects**. If they did not change, use the installed
   GeneXus IDE's Apply Pattern action; re-read again after saving in the IDE
   and record whether the expected derived change finally arrived. Do not
   report successful regeneration merely because a `versionToken` changed.
6. Restore the original property with a new version token, independently read
   back instance **and** derived objects, and report residual differences.
   Repeat separately for `K2BPrompt`, `K2BTrnForm` and `K2BMenu` only where
   the vendor's actual manifest and parent constraints permit it.

For the **vendor integration** comparison, install its licensed BL package and
assistant skill into a separate GeneXus for Agents setup using the vendor's
instructions. Capture which exact BL operation each skill calls, its inputs,
response, side effects and regeneration evidence. Classify each operation as:
existing MCP equivalent, SDK/IDE-only operation, or missing optional adapter.
No vendor binary or skill contents belong in this repository.

## Unverified before closing the issue

- The installed K2BTools 16 `k2btools-ui` skill/BL contracts are not available
  in this environment, so mapping vendor-specific action names would be guesswork.
- The first-apply, property-change-and-reapply round trip still requires live
  licensed GX18/K2BTools 16 evidence, including IDE verification of the derived
  object and rollback to its original state.
- The GX17 Designer bridge needs a separate GX18 compatibility test and a
  versioned IDE extension before it can be advertised for that SDK major.

The smallest safe next implementation is an **optional** adapter only for BL
operations that remain absent after this matrix has been exercised on a
licensed installation. Do not implement a generic adapter before recording
those signatures and side effects.
