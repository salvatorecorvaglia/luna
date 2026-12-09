export const IPC = {
  // Connections
  CONNECTION_LIST: 'connection:list',
  CONNECTION_GET: 'connection:get',
  CONNECTION_CREATE: 'connection:create',
  CONNECTION_UPDATE: 'connection:update',
  CONNECTION_RENAME_FOLDER: 'connection:rename-folder',
  CONNECTION_DELETE: 'connection:delete',
  CONNECTION_DELETE_ALL: 'connection:delete-all',
  CONNECTION_REORDER: 'connection:reorder',
  CONNECTION_EXPORT: 'connection:export',
  CONNECTION_IMPORT: 'connection:import',
  CONNECTION_IMPORT_FROM_FILE: 'connection:import-from-file',
  CONNECTION_IMPORT_SSH_CONFIG: 'connection:import-ssh-config',

  // SSH
  SSH_CONNECT: 'ssh:connect',
  SSH_DISCONNECT: 'ssh:disconnect',
  SSH_SEND_DATA: 'ssh:send-data',
  SSH_RESIZE: 'ssh:resize',
  SSH_ACK_DATA: 'ssh:ack-data',

  // SSH Events (main -> renderer)
  SSH_ON_DATA: 'ssh:on-data',
  SSH_ON_CLOSE: 'ssh:on-close',
  SSH_ON_ERROR: 'ssh:on-error',
  SSH_ON_STATUS: 'ssh:on-status',
  SSH_ON_HOST_KEY_CHANGE: 'ssh:on-host-key-change',
  SSH_TRUST_HOST_KEY: 'ssh:trust-host-key',
  SSH_LIST_ACTIVE_PORT_FORWARDS: 'ssh:list-active-port-forwards',
  SSH_START_PORT_FORWARD: 'ssh:start-port-forward',
  SSH_STOP_PORT_FORWARD: 'ssh:stop-port-forward',

  // Storage (provider-agnostic — works for both SFTP and S3 sessions via the registry)
  STORAGE_LIST: 'storage:list',
  STORAGE_STAT: 'storage:stat',
  STORAGE_MKDIR: 'storage:mkdir',
  STORAGE_RENAME: 'storage:rename',
  STORAGE_DELETE: 'storage:delete',
  STORAGE_READ_FILE: 'storage:read-file',
  STORAGE_WRITE_FILE: 'storage:write-file',
  STORAGE_DOWNLOAD: 'storage:download',
  STORAGE_ENQUEUE_BATCH: 'storage:enqueue-batch',
  STORAGE_UPLOAD: 'storage:upload',
  /** Fired when a list() call hit the safety cap and stopped paginating. */
  STORAGE_LIST_TRUNCATED: 'storage:list-truncated',

  // S3
  S3_CONNECT: 's3:connect',
  S3_DISCONNECT: 's3:disconnect',
  S3_TEST_CONNECTION: 's3:test-connection',
  S3_GENERATE_PRESIGNED_URL: 's3:generate-presigned-url',

  // Shell & Local PTY
  SHELL_JOIN_PATH: 'shell:join-path',
  SHELL_CLI_REFERENCE: 'shell:cli-reference',
  SHELL_EXPORT_AUDIT_LOG: 'shell:export-audit-log',
  SHELL_READDIR: 'shell:readdir',
  SHELL_HOME_DIR: 'shell:home-dir',
  SHELL_OPEN_FILE_DIALOG: 'shell:open-file-dialog',
  SHELL_SAVE_FILE_DIALOG: 'shell:save-file-dialog',
  SHELL_CHECK_FILE: 'shell:check-file',
  SHELL_READ_FILE: 'shell:read-file',
  SHELL_WRITE_FILE: 'shell:write-file',

  // Local terminal (PTY)
  LOCAL_TERMINAL_SPAWN: 'local-terminal:spawn',
  LOCAL_TERMINAL_KILL: 'local-terminal:kill',
  LOCAL_TERMINAL_SEND_DATA: 'local-terminal:send-data',
  LOCAL_TERMINAL_RESIZE: 'local-terminal:resize',
  LOCAL_TERMINAL_ACK_DATA: 'local-terminal:ack-data',

  // Local terminal events (main -> renderer)
  LOCAL_TERMINAL_ON_DATA: 'local-terminal:on-data',
  LOCAL_TERMINAL_ON_EXIT: 'local-terminal:on-exit',

  // Transfers (main -> renderer)
  TRANSFER_PROGRESS: 'transfer:progress',
  TRANSFER_COMPLETE: 'transfer:complete',
  TRANSFER_ERROR: 'transfer:error',
  TRANSFER_CANCEL: 'transfer:cancel',
  TRANSFER_CANCEL_BY_SESSION: 'transfer:cancel-by-session',

  // Credentials
  CREDENTIAL_ON_TAMPER: 'credential:on-tamper',
  STORAGE_COMPARE_DIRECTORIES: 'storage:compare-directories',

  // Settings
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  SETTINGS_GET_ALL: 'settings:get-all',

  // App
  APP_CHECK_UPDATE: 'app:check-update',
  APP_INSTALL_UPDATE: 'app:install-update',
  APP_GET_VERSION: 'app:get-version',
  APP_GET_LOG_PATH: 'app:get-log-path',
  APP_OPEN_LOG_FILE: 'app:open-log-file',
  APP_GET_ACTIVE_SESSIONS: 'app:get-active-sessions',
  APP_GET_CREDENTIAL_BACKEND: 'app:get-credential-backend',
  APP_OPEN_RELEASE_PAGE: 'app:open-release-page',
  APP_OPEN_EXTERNAL: 'app:open-external',

  // App update events (main -> renderer)
  APP_UPDATE_AVAILABLE: 'app:update-available',
  APP_UPDATE_DOWNLOAD_PROGRESS: 'app:update-download-progress',
  APP_UPDATE_DOWNLOADED: 'app:update-downloaded',
  APP_UPDATE_ERROR: 'app:update-error',
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_CLOSE: 'window:close',
  WINDOW_IS_MAXIMIZED: 'window:is-maximized',

  // Transfers (additional)
  TRANSFER_CANCELLED: 'transfer:cancelled',

  SSH_TEST_CONNECTION: 'ssh:test-connection',
  // Logging
  LOG_MESSAGE: 'log:message',

  // Snippets
  SNIPPET_LIST: 'snippet:list',
  SNIPPET_CREATE: 'snippet:create',
  SNIPPET_UPDATE: 'snippet:update',
  SNIPPET_DELETE: 'snippet:delete',

  // Workspaces
  WORKSPACE_LIST: 'workspace:list',
  WORKSPACE_CREATE: 'workspace:create',
  WORKSPACE_DELETE: 'workspace:delete',
} as const;

/** Resource limits — centralised so renderer + main agree. */
export const LIMITS = {
  // Worst-case JSON escaping of editable text stays below the IPC envelope.
  MAX_EDITABLE_BYTES: 512 * 1024,
  MAX_IPC_PAYLOAD_BYTES: 4 * 1024 * 1024,
  /** Larger remote files must be downloaded instead of previewed. */
  MAX_PREVIEW_BYTES: 5 * 1024 * 1024,
  /**
   * Ceiling on any single local-file read or write main does on the renderer's
   * behalf (file read, save dialog, audit export, connection import).
   * Editor saves use the smaller MAX_EDITABLE_BYTES limit.
   * Was restated as a bare `50 * 1024 * 1024` in five places.
   */
  MAX_LOCAL_FILE_BYTES: 50 * 1024 * 1024,
  /** Hard cap on terminal scrollback lines (settings UI clamps to this). */
  MAX_SCROLLBACK: 100_000,
  /** Minimum terminal scrollback lines. Must match the clamp in SETTINGS_SET. */
  MIN_SCROLLBACK: 1_000,
  /** Minimum terminal font size (px). */
  MIN_FONT_SIZE: 8,
  /** Maximum terminal font size (px). */
  MAX_FONT_SIZE: 32,
  /** Default terminal font size (px). */
  DEFAULT_FONT_SIZE: 14,
  /** Hard cap on concurrent SFTP transfers. */
  MAX_CONCURRENT_TRANSFERS: 10,
  /** Per-op storage timeout (ms). list/stat/mkdir/rename/delete/read all use this. */
  STORAGE_OP_TIMEOUT_MS: 30_000,
  /** Hard cap on transfers waiting in the queue (excluding in-flight). Protects main process from OOM. */
  MAX_TRANSFER_BATCH: 16,
  MAX_QUEUED_TRANSFERS: 1_000,
  /** Per-op SSH connect timeout (ms). Wraps the entire connect promise so renderers never hang. */
  SSH_CONNECT_TIMEOUT_MS: 60_000,
  /** Maximum total entries returned by a single S3 list call. Prevents OOM on huge buckets. */
  MAX_S3_LIST_ENTRIES: 50_000,
  /**
   * Cap on the element count of a bulk connection operation (reorder, import).
   *
   * These handlers run one synchronous sqlite statement per element inside a
   * transaction, so their real bound was the 4 MiB IPC payload ceiling — around
   * 100k statements executed on the main thread, freezing every live SSH
   * session's event loop for the duration. Every other bulk handler in the app
   * already caps its input; these two were missed.
   */
  MAX_BULK_CONNECTIONS: 5_000,
} as const;

/**
 * File extensions treated as binary for preview purposes. Shared between
 * SFTP and S3 readFile implementations to avoid drift.
 */
export { BINARY_PREVIEW_EXTENSIONS } from './file-types';
