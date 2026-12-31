# Configure the GeneXus 18 SDK Path

Nexus IDE connects to your Knowledge Base through a local MCP backend powered by your GeneXus 18 installation.

## Prerequisites

- **GeneXus 18** installed locally on Windows.
- Default installation path: `C:\Program Files (x86)\GeneXus\GeneXus18`.

## Settings to verify

- **`genexus.installationPath`**: Set this if GeneXus 18 is installed in a custom directory. If you keep the default path, this step completes automatically as soon as your Knowledge Base opens.
- **`genexus.mcpPort`**: Port used by the local MCP Gateway (default `5000`).
- **`genexus.autoStartBackend`**: Starts the MCP backend automatically when the extension activates (default `true`).
