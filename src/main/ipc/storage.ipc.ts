import { IPC, LIMITS } from '@shared/constants';
import { takeStorageToken } from '../lib/rate-limiter';
import {
  assertBoundedInt,
  assertEditableText,
  assertNonEmptyString,
  assertSafeRealAbsolutePath,
  assertValidPath,
} from '../lib/validate';
import { folderSyncService } from '../services/folder-sync-service';
import { listLocalDirectory } from '../services/storage/local-directory';
import { storageRegistry } from '../services/storage/registry';
import type { StorageProvider } from '../services/storage/types';
import { transferQueue } from '../services/transfer-queue';

export { __resetStorageRateLimiter } from '../lib/rate-limiter';

/** Per-side ceiling on folder-comparison input. */
const MAX_COMPARE_ENTRIES = 50_000;

const VALID_SYNC_DIRECTIONS = new Set(['sync-to-remote', 'sync-to-local', 'bi-directional']);

import { ErrorCode, LunaError } from '@shared/errors';
import type {
  StorageBatchResult,
  StorageDeleteParams,
  StorageListParams,
  StorageMkdirParams,
  StorageReadFileParams,
  StorageRenameParams,
  StorageStatParams,
  StorageTransferParams,
} from '@shared/types/storage-provider';
import type { TransferType } from '@shared/types/transfer';
import { registerHandler } from '../lib/ipc-handler';

/**
 * Provider-agnostic IPC handlers. Each call resolves the StorageProvider for
 * the session via the registry, so SFTP and S3 sessions go through the same
 * channels — the renderer doesn't have to branch on provider kind.
 */
/**
 * Resolve the provider for a session, then draw a rate-limit token.
 *
 * The order is the point. takeStorageToken() used to run first, so any
 * renderer-supplied string allocated a bucket before anyone checked the session
 * existed. Buckets are capped at 1024 with oldest-insertion eviction, which gave
 * a renderer that had burnt its own budget a way to get a fresh one: spam 1024
 * junk session ids, evict its own throttled bucket, carry on. Requiring the
 * session first means only live sessions can ever create a bucket.
 */
function requireMeteredProvider(sessionId: string): StorageProvider {
  const provider = storageRegistry.require(sessionId);
  takeStorageToken(sessionId);
  return provider;
}

function assertTransferId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  ) {
    throw new LunaError('transferId must be a UUID v4', ErrorCode.VALIDATION_ERROR);
  }
}

export function registerStorageHandlers(): void {
  registerHandler(IPC.STORAGE_LIST, async (_event, params: StorageListParams) => {
    assertNonEmptyString(params.sessionId, 'sessionId');
    assertValidPath(params.path, 'path');
    if (params.requireComplete !== undefined && typeof params.requireComplete !== 'boolean') {
      throw new LunaError('requireComplete must be a boolean', ErrorCode.VALIDATION_ERROR);
    }
    const provider = requireMeteredProvider(params.sessionId);
    return params.requireComplete
      ? provider.list(params.sessionId, params.path, true)
      : provider.list(params.sessionId, params.path);
  });

  registerHandler(IPC.STORAGE_STAT, async (_event, params: StorageStatParams) => {
    assertNonEmptyString(params.sessionId, 'sessionId');
    assertValidPath(params.path, 'path');
    return requireMeteredProvider(params.sessionId).stat(params.sessionId, params.path);
  });

  registerHandler(IPC.STORAGE_MKDIR, async (_event, params: StorageMkdirParams) => {
    assertNonEmptyString(params.sessionId, 'sessionId');
    assertValidPath(params.path, 'path');
    return requireMeteredProvider(params.sessionId).mkdir(params.sessionId, params.path);
  });

  registerHandler(IPC.STORAGE_RENAME, async (_event, params: StorageRenameParams) => {
    assertNonEmptyString(params.sessionId, 'sessionId');
    assertValidPath(params.oldPath, 'oldPath');
    assertValidPath(params.newPath, 'newPath');
    return requireMeteredProvider(params.sessionId).rename(
      params.sessionId,
      params.oldPath,
      params.newPath,
    );
  });

  registerHandler(IPC.STORAGE_DELETE, async (_event, params: StorageDeleteParams) => {
    assertNonEmptyString(params.sessionId, 'sessionId');
    assertValidPath(params.path, 'path');
    if (typeof params.isDirectory !== 'boolean') {
      throw new LunaError('isDirectory must be a boolean', ErrorCode.VALIDATION_ERROR);
    }
    return requireMeteredProvider(params.sessionId).remove(
      params.sessionId,
      params.path,
      params.isDirectory,
    );
  });

  registerHandler(IPC.STORAGE_READ_FILE, async (_event, params: StorageReadFileParams) => {
    assertNonEmptyString(params.sessionId, 'sessionId');
    assertValidPath(params.path, 'path');
    if (params.maxSize !== undefined) {
      assertBoundedInt(params.maxSize, 'maxSize', 1, LIMITS.MAX_PREVIEW_BYTES);
    }
    return requireMeteredProvider(params.sessionId).readFile(
      params.sessionId,
      params.path,
      params.maxSize,
    );
  });

  registerHandler(
    IPC.STORAGE_WRITE_FILE,
    async (_event, params: { sessionId: string; path: string; content: string }) => {
      assertNonEmptyString(params.sessionId, 'sessionId');
      assertValidPath(params.path, 'path');
      assertEditableText(params.content);
      return requireMeteredProvider(params.sessionId).writeFile(
        params.sessionId,
        params.path,
        params.content,
      );
    },
  );

  // These two deliberately do NOT call takeStorageToken, unlike every other
  // handler in this file.
  //
  // The token bucket is 30 deep, refilling at 10/sec — sized for interactive
  // browsing. Enqueueing is a legitimately bursty operation: a folder sync or
  // a multi-file drag-and-drop fires one call per file, so metering it here
  // would reject the tail of any bulk transfer with a rate-limit error the
  // user can do nothing about. The real bound is the queue itself
  // (LIMITS.MAX_QUEUED_TRANSFERS = 1000, enforced in transferQueue.enqueue),
  // which is the correct place for it: it caps depth rather than arrival rate,
  // and the actual network work is already bounded by MAX_CONCURRENT_TRANSFERS.
  async function enqueue(type: TransferType, params: StorageTransferParams): Promise<string> {
    assertTransferId(params?.transferId);
    assertNonEmptyString(params.sessionId, 'sessionId');
    assertValidPath(params.remotePath, 'remotePath');
    const safeLocal = await assertSafeRealAbsolutePath(params.localPath, 'localPath');
    return transferQueue.enqueue(
      type,
      params.sessionId,
      safeLocal,
      params.remotePath,
      params.transferId,
    );
  }
  registerHandler(IPC.STORAGE_DOWNLOAD, (_event, params) => enqueue('download', params));
  registerHandler(IPC.STORAGE_UPLOAD, (_event, params) => enqueue('upload', params));
  registerHandler(IPC.STORAGE_ENQUEUE_BATCH, async (_event, entries) => {
    if (!Array.isArray(entries) || entries.length > LIMITS.MAX_TRANSFER_BATCH) {
      throw new LunaError('Invalid transfer batch size', ErrorCode.VALIDATION_ERROR);
    }
    const results: StorageBatchResult[] = [];
    for (const entry of entries) {
      try {
        if (entry?.type !== 'upload' && entry?.type !== 'download') {
          throw new LunaError('Invalid transfer direction', ErrorCode.VALIDATION_ERROR);
        }
        results.push({ id: await enqueue(entry.type, entry) });
      } catch (error) {
        results.push({ error: LunaError.fromUnknown(error).message });
      }
    }
    return results;
  });

  registerHandler(IPC.STORAGE_COMPARE_DIRECTORIES, async (_event, params) => {
    assertNonEmptyString(params?.sessionId, 'sessionId');
    assertValidPath(params.localPath, 'localPath');
    assertValidPath(params.remotePath, 'remotePath');
    if (params.direction !== undefined && !VALID_SYNC_DIRECTIONS.has(params.direction)) {
      throw new LunaError('Invalid folder comparison direction', ErrorCode.VALIDATION_ERROR);
    }
    const provider = requireMeteredProvider(params.sessionId);
    const [local, remote] = await Promise.all([
      listLocalDirectory(params.localPath, MAX_COMPARE_ENTRIES),
      provider.list(params.sessionId, params.remotePath, true),
    ]);
    if (remote.length > MAX_COMPARE_ENTRIES) {
      throw new LunaError(
        `Folder comparison is limited to ${MAX_COMPARE_ENTRIES} remote entries. Choose a narrower folder.`,
        ErrorCode.VALIDATION_ERROR,
      );
    }
    return folderSyncService.compareDirectories(
      local
        .filter((entry) => !entry.isDirectory)
        .map((entry) => ({
          relativePath: entry.name,
          size: entry.size,
          mtime: entry.modifiedAt,
        })),
      remote,
      params.direction,
    );
  });
}
