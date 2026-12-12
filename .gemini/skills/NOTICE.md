# Third-party skills — attribution

The following skill bundles under `.gemini/skills/` are imported (and may be locally adapted) from the official **[`genexuslabs/genexus-skills`](https://github.com/genexuslabs/genexus-skills)** repository:

| Local path | Upstream path | License |
|---|---|---|
| `nexa/` | `nexa/` | Apache License 2.0 |
| `frontend/chameleon-controls-library/` | `frontend/chameleon-controls-library/` | Apache License 2.0 |
| `frontend/design-system-builder/` | `frontend/design-system-builder/` | Apache License 2.0 |
| `frontend/mercury-design-system/` | `frontend/mercury-design-system/` | Apache License 2.0 |
| `frontend/ui-creator/` | `frontend/ui-creator/` | Apache License 2.0 |

Full upstream license text: [`LICENSE.upstream`](./LICENSE.upstream).

This Genexus18MCP repository itself remains MIT-licensed (see top-level [`LICENSE`](../../LICENSE)). The imported skills retain their original Apache 2.0 terms; modifications, if any, are tracked in this repo's git history.

## Upstream status

The `genexuslabs/genexus-skills` repository cited above no longer answers publicly (HTTP 404 checked on 2026-12-13). The bundled copies are therefore frozen snapshots: `nexa/` has not been refreshed from upstream since the import in commit `04d91f4c` (2026-09-09), and no public source or license is available for newer releases.

The **GeneXus for Agents** installer ships a newer `nexa` (1.4.1, per issue #1181) and copies it into the skill folders of the user's agents. This repository does not redistribute that newer version because its license is not declared. Until GeneXus confirms redistribution terms, prefer the skill installed locally by GeneXus for Agents when it exists; the copy here is the fallback served by the Gateway as `genexus://kb/skills/nexa`.

The former manual refresh procedure (clone upstream, copy `nexa/` and `frontend/`) was removed because its source is gone. See issue #1181.
