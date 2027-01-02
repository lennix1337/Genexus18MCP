export const GX_SCHEME = "gxkb18";

// Configuration keys
export const CONFIG_SECTION = "genexus";
export const CONFIG_MCP_PORT = "mcpPort";
export const CONFIG_AUTO_START = "autoStartBackend";
export const CONFIG_KB_PATH = "kbPath";
export const CONFIG_INSTALL_PATH = "installationPath";
export const CONFIG_EXPLORER_AUTO_REVEAL = "explorer.autoReveal";

// Default values
export const DEFAULT_MCP_PORT = 5000;
export const DEFAULT_STATUS_BAR_TIMEOUT = 5000;
export const HEALTH_CHECK_INTERVAL = 10000;
export const HEALTH_CHECK_TIMEOUT = 5000;
export const HEALTH_CHECK_TIMEOUT_INDEXING = 15000;

// Command, View, and MCP Provider IDs
export const COMMAND_PREFIX = "nexus-ide";
export const COMMAND_OPEN_KB = "nexus-ide.openKb";
export const COMMAND_INDEX_KB = "nexus-ide.indexKb";
export const COMMAND_RESTART_BACKEND = "nexus-ide.restartBackend";
export const COMMAND_RETRY_HYDRATION = "nexus-ide.retryHydration";
export const COMMAND_SHOW_OUTPUT = "nexus-ide.showOutput";
export const COMMAND_SEARCH_KB_SOURCE = "nexus-ide.searchKbSource";
export const COMMAND_SEARCH_KB_SOURCE_TOGGLE_CASE =
  "nexus-ide.searchKbSource.toggleCaseSensitive";
export const COMMAND_SEARCH_KB_SOURCE_SELECT_SCOPE =
  "nexus-ide.searchKbSource.selectScope";
export const COMMAND_SEARCH_KB_SOURCE_SELECT_TYPE =
  "nexus-ide.searchKbSource.selectTypeFilter";
export const COMMAND_SEARCH_KB_SOURCE_CANCEL =
  "nexus-ide.searchKbSource.cancel";
export const COMMAND_SEARCH_KB_SOURCE_CLEAR =
  "nexus-ide.searchKbSource.clear";
export const COMMAND_SEARCH_KB_SOURCE_LOAD_MORE =
  "nexus-ide.searchKbSource.loadMore";
export const COMMAND_SEARCH_KB_SOURCE_OPEN_HIT =
  "nexus-ide.searchKbSource.openHit";
export const LANGUAGE_STATUS_BACKEND_ID = "nexus-ide.backendStatus";
export const LANGUAGE_STATUS_KB_CONTEXT_ID = "nexus-ide.kbContextStatus";
export const VIEW_EXPLORER = "genexusExplorer";
export const VIEW_SOURCE_SEARCH = "genexusSourceSearch";
export const VIEW_ACTIONS = "genexusActions";
export const MCP_SERVER_PROVIDER_ID = "genexus-mcp";
export const MCP_SERVER_LABEL = "GeneXus MCP";

// State keys
export const STATE_KEY_FOLDER_ADDED = "genexus.kbFolderAdded_V6";
export const STATE_KEY_MCP_DISCOVERY = "genexus.mcpDiscovery_V1";

// Context keys
export const CONTEXT_ACTIVE_PART = "genexus.activePart";
export const CONTEXT_KB_READY = "genexus.kbReady";
export const CONTEXT_SOURCE_SEARCH_RUNNING = "genexus.sourceSearchRunning";
export const ROOT_PARENT_NAME = "Root Module";
