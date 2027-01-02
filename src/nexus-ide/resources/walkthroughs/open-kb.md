# Open a GeneXus Knowledge Base

Use **GeneXus: Open KB** to start the local MCP backend and mount your Knowledge Base in **KB Explorer**.

- If `genexus.kbPath` is unset, **GeneXus: Open KB** prompts you to select your Knowledge Base folder (containing a `.gxw` file) and saves it to workspace settings.
- If `genexus.kbPath` is already configured, **GeneXus: Open KB** opens the configured Knowledge Base immediately. To switch to a different Knowledge Base, update `genexus.kbPath` in Settings.

## Workspace Trust

Because Nexus IDE launches a local MCP backend process to read and build your Knowledge Base, VS Code **Workspace Trust** must be granted first.

- In an untrusted workspace, Nexus IDE runs in limited mode and will prompt you to manage Workspace Trust before starting the backend.
- Once Workspace Trust is granted, Nexus IDE starts the MCP backend, mounts KB Explorer automatically when configured, or lets **GeneXus: Open KB** prompt for `genexus.kbPath` if unset.
