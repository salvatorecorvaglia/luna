import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { IPC } from '@shared/constants';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Capture the handlers as they're registered so we can drive them directly.
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
}));

const listMock = vi.fn().mockResolvedValue([]);
const writeFileMock = vi.fn();
vi.mock('../../../src/main/services/storage/registry', () => ({
  storageRegistry: {
    require: vi.fn(() => ({
      list: listMock,
      stat: vi.fn(),
      mkdir: vi.fn(),
      rename: vi.fn(),
      remove: vi.fn(),
      readFile: vi.fn(),
      writeFile: writeFileMock,
    })),
  },
}));
vi.mock('../../../src/main/services/transfer-queue', () => ({
  transferQueue: { enqueue: vi.fn() },
}));

const home = homedir();
const sandboxRoot = mkdtempSync(join(home, '.luna-test-storageipc-'));
const sandboxFile = join(sandboxRoot, 'file.bin');
writeFileSync(sandboxFile, 'data');

afterAll(() => {
  try {
    rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

import {
  __resetStorageRateLimiter,
  registerStorageHandlers,
} from '../../../src/main/ipc/storage.ipc';

beforeEach(() => {
  handlers.clear();
  listMock.mockClear();
  writeFileMock.mockClear();
  __resetStorageRateLimiter();
  registerStorageHandlers();
});

describe('storage.ipc rate limiter', () => {
  it('allows bursts up to the bucket cap', async () => {
    const list = handlers.get(IPC.STORAGE_LIST)!;
    // 30-token bucket: 30 calls in a row should all succeed.
    for (let i = 0; i < 30; i++) {
      await list({}, { sessionId: 's1', path: '/' });
    }
    expect(listMock).toHaveBeenCalledTimes(30);
  });

  it('throws when the bucket is exhausted', async () => {
    const list = handlers.get(IPC.STORAGE_LIST)!;
    for (let i = 0; i < 30; i++) {
      await list({}, { sessionId: 's1', path: '/' });
    }
    // 31st call within the same instant overflows.
    await expect(list({}, { sessionId: 's1', path: '/' })).rejects.toThrow(/rate limit/);
  });

  it('isolates buckets per session', async () => {
    const list = handlers.get(IPC.STORAGE_LIST)!;
    for (let i = 0; i < 30; i++) {
      await list({}, { sessionId: 's1', path: '/' });
    }
    // Different session keeps its own full bucket.
    await expect(list({}, { sessionId: 's2', path: '/' })).resolves.not.toThrow();
  });
});

describe('storage IPC — validation', () => {
  it('list rejects empty sessionId', async () => {
    await expect(handlers.get(IPC.STORAGE_LIST)!({}, { sessionId: '', path: '/' })).rejects.toThrow(
      /sessionId/,
    );
  });

  it('stat rejects empty path', async () => {
    await expect(
      handlers.get(IPC.STORAGE_STAT)!({}, { sessionId: 's1', path: '' }),
    ).rejects.toThrow(/path/);
  });

  it('readFile rejects out-of-range maxSize', async () => {
    await expect(
      handlers.get(IPC.STORAGE_READ_FILE)!({}, { sessionId: 's1', path: '/x', maxSize: 0 }),
    ).rejects.toThrow();
  });
});

describe('storage IPC — transfers', () => {
  it('download enqueues with resolved local path', async () => {
    const { transferQueue } = await import('../../../src/main/services/transfer-queue');
    const enqueue = transferQueue.enqueue as ReturnType<typeof vi.fn>;
    enqueue.mockResolvedValue('t1');

    const out = await handlers.get(IPC.STORAGE_DOWNLOAD)!(
      {},
      {
        transferId: '00000000-0000-4000-8000-000000000001',
        sessionId: 's1',
        remotePath: '/srv/a.txt',
        localPath: sandboxFile,
      },
    );
    expect(enqueue).toHaveBeenCalledWith(
      'download',
      's1',
      sandboxFile,
      '/srv/a.txt',
      '00000000-0000-4000-8000-000000000001',
    );
    expect(out).toBe('t1');
  });

  it('accepts valid items and reports rejected items in batch order', async () => {
    const { transferQueue } = await import('../../../src/main/services/transfer-queue');
    vi.mocked(transferQueue.enqueue).mockResolvedValueOnce('accepted');
    const entry = {
      type: 'upload',
      transferId: '00000000-0000-4000-8000-000000000001',
      sessionId: 's1',
      remotePath: '/srv/a.txt',
      localPath: sandboxFile,
    };
    const result = await handlers.get(IPC.STORAGE_ENQUEUE_BATCH)!({}, [
      entry,
      { ...entry, transferId: 'invalid' },
    ]);
    expect(result).toEqual([{ id: 'accepted' }, { error: 'transferId must be a UUID v4' }]);
  });

  it('download refuses path outside home', async () => {
    await expect(
      handlers.get(IPC.STORAGE_DOWNLOAD)!(
        {},
        { sessionId: 's1', remotePath: '/srv/x', localPath: '/etc/passwd' },
      ),
    ).rejects.toThrow();
  });
});

describe('storage IPC — writeFile', () => {
  it('delegates to provider.writeFile', async () => {
    writeFileMock.mockResolvedValue(undefined);

    await handlers.get(IPC.STORAGE_WRITE_FILE)!(
      {},
      { sessionId: 's1', path: '/remote/file.txt', content: 'content' },
    );

    expect(writeFileMock).toHaveBeenCalledWith('s1', '/remote/file.txt', 'content');
  });

  it('rejects invalid content type', async () => {
    await expect(
      handlers.get(IPC.STORAGE_WRITE_FILE)!(
        {},
        { sessionId: 's1', path: '/remote/file.txt', content: 123 },
      ),
    ).rejects.toThrow(/content/);
  });
});

describe('storage.ipc compare-directories metering', () => {
  it('requires a live session before drawing a rate token', async () => {
    // Regression: the handler took a token for any sessionId string (or none),
    // so junk ids created buckets — the 1024-bucket eviction trick the other
    // handlers close by resolving the session first.
    const { storageRegistry } = await import('../../../src/main/services/storage/registry');
    vi.mocked(storageRegistry.require).mockImplementationOnce(() => {
      throw new Error('No storage provider registered for junk');
    });
    const compare = handlers.get(IPC.STORAGE_COMPARE_DIRECTORIES)!;
    await expect(
      compare({}, { sessionId: 'junk', localPath: '/local', remotePath: '/remote' }),
    ).rejects.toThrow(/No storage provider/);
  });

  it('rejects a missing sessionId instead of skipping the meter', async () => {
    const compare = handlers.get(IPC.STORAGE_COMPARE_DIRECTORIES)!;
    await expect(compare({}, { localEntries: [], remoteEntries: [] })).rejects.toThrow(/sessionId/);
  });
});

describe('storage write and transfer boundaries', () => {
  it('rejects missing or malformed renderer transfer IDs', async () => {
    await expect(
      handlers.get(IPC.STORAGE_DOWNLOAD)!(
        {},
        { sessionId: 's1', localPath: sandboxFile, remotePath: '/file' },
      ),
    ).rejects.toThrow(/transferId/);
    await expect(
      handlers.get(IPC.STORAGE_DOWNLOAD)!(
        {},
        { transferId: 'invalid', sessionId: 's1', localPath: sandboxFile, remotePath: '/file' },
      ),
    ).rejects.toThrow(/transferId/);
  });
  it('rejects oversized editable content before calling the provider', async () => {
    await expect(
      handlers.get(IPC.STORAGE_WRITE_FILE)!(
        {},
        { sessionId: 's1', path: '/file', content: 'a'.repeat(512 * 1024 + 1) },
      ),
    ).rejects.toThrow(/editing limit/);
    expect(writeFileMock).not.toHaveBeenCalled();
  });
});
