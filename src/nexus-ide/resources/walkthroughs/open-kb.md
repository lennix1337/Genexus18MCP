# Open a GeneXus Knowledge Base

Use **GeneXus: Open KB** to select your Knowledge Base directory (the folder containing your `.gxw` file) and mount it in **KB Explorer**.

## Workspace Trust

Because Nexus IDE launches a local MCP backend process to read and build your Knowledge Base, VS Code **Workspace Trust** must be granted first.

- In an untrusted workspace, Nexus IDE runs in limited mode and will prompt you to manage Workspace Trust before starting the backend.
- Once trusted, **Open KB** saves `genexus.kbPath`, starts the MCP backend, and materializes your KB objects into the Explorer.
