import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import { BINARY_PREVIEW_EXTENSIONS, LIMITS } from '@shared/constants';
import type { SftpEntry } from '@shared/types/sftp';
import type { ReadStreamOptions, SFTPWrapper, WriteStreamOptions } from 'ssh2';
import { getTransferTunables } from '../config/runtime';
import { AbortError, SftpTransferError, SshConnectionError } from '../lib/errors';
import log from '../lib/logger';
import { assertEditableText } from '../lib/validate';
import { TimeoutError, withTimeout } from '../lib/with-timeout';
import { SftpChannelPool } from './sftp/channel-pool';
import { formatPermissions } from './sftp/sftp-helpers';
import { runPipeDownloadToFile, runPipeTransfer } from './storage/pipe-transfer';
import { openUploadSource } from './storage/upload-source';

// Deliberately do NOT import transferQueue here — that created a cycle
// (sftp-manager ↔ transfer-queue). Transfer enqueueing is the IPC layer's
// responsibility now; sftp-manager only owns the streaming primitives.

type StepCallback = (transferred: number, chunk: number, total: number) => void;

// Idle timings are read lazily via getSftpIdleTunables(). They used to be read
// at module load, which meant importing this module opened the database and ran
// every migration — before index.ts had taken the single-instance lock. See the
// comment on getSftpIdleTunables in config/runtime.ts.
//
// The abort-cleanup delay is read per transfer via getTransferTunables() so a
// settings change takes effect without a restart.

/**
 * Suffix an upload streams to before being published at its real remote
 * path. A crash or dropped connection mid-upload then leaves only this
 * harmless temp file behind instead of a partial/corrupted file at the real
 * destination.
 */
const PARTIAL_UPLOAD_SUFFIX = '.luna-partial';

/** How long cleanup waits for the server to acknowledge an unlink. */
const CLEANUP_UNLINK_TIMEOUT_MS = 5_000;

/**
 * Remove a remote file, giving up after a few seconds.
 *
 * Used only for cleanup. On a dead channel ssh2 accepts the request and never
 * calls back, so an unbounded wait here stopped a cancelled upload from ever
 * unwinding — and the transfer queue only frees the concurrency slot when it
 * does, so each such cancel permanently cost one slot.
 */
function unlinkBestEffort(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, CLEANUP_UNLINK_TIMEOUT_MS);
    try {
      sftp.unlink(remotePath, () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

class SftpManager extends SftpChannelPool {
  async list(sessionId: string, remotePath: string): Promise<SftpEntry[]> {
    return this.runOp(sessionId, 'list', (sftp) => {
      return new Promise<SftpEntry[]>((resolve, reject) => {
        sftp.readdir(remotePath, (err, list) => {
          if (err) return reject(err);
          const entries: SftpEntry[] = list.map((item) => {
            const fileType = item.attrs.mode & 0o170000;
            const isDir = fileType === 0o40000;
            const isLink = fileType === 0o120000;
            return {
              name: item.filename,
              // Strip any trailing separators on remotePath before joining so
              // a caller-supplied `/home/user/` doesn't yield `//file`, which
              // downstream rename/delete then sees as a different entry.
              path:
                remotePath === '/'
                  ? `/${item.filename}`
                  : `${remotePath.replace(/\/+$/, '')}/${item.filename}`,
              size: item.attrs.size,
              modifiedAt: item.attrs.mtime,
              isDirectory: isDir,
              isSymlink: isLink,
              permissions: formatPermissions(item.attrs.mode),
              owner: item.attrs.uid,
              group: item.attrs.gid,
            };
          });
          resolve(entries);
        });
      });
    });
  }

  async mkdir(sessionId: string, remotePath: string): Promise<void> {
    return this.runOp(sessionId, 'mkdir', (sftp) => {
      return new Promise<void>((resolve, reject) => {
        sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve()));
      });
    });
  }

  async rename(sessionId: string, oldPath: string, newPath: string): Promise<void> {
    return this.runOp(sessionId, 'rename', (sftp) => {
      return new Promise<void>((resolve, reject) => {
        sftp.rename(oldPath, newPath, (err) => (err ? reject(err) : resolve()));
      });
    });
  }

  async remove(sessionId: string, remotePath: string, isDirectory: boolean): Promise<void> {
    if (isDirectory) {
      const controller = new AbortController();
      let inFlight = 0;
      const waiters: (() => void)[] = [];
      const runRequest = async <T>(request: () => Promise<T>): Promise<T> => {
        if (inFlight >= SftpManager.REMOVE_DIR_BATCH_SIZE) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        } else {
          inFlight++;
        }
        try {
          if (controller.signal.aborted) throw new AbortError('Directory removal stopped');
          return await request();
        } finally {
          const next = waiters.shift();
          if (next) next();
          else inFlight--;
        }
      };
      try {
        return await this.runOp(
          sessionId,
          'rmdir',
          (sftp) => this.removeDir(sftp, remotePath, runRequest),
          LIMITS.STORAGE_OP_TIMEOUT_MS * 4,
        );
      } finally {
        controller.abort();
      }
    }
    return this.runOp(sessionId, 'unlink', (sftp) => {
      return new Promise<void>((resolve, reject) => {
        sftp.unlink(remotePath, (err) => (err ? reject(err) : resolve()));
      });
    });
  }

  /** Hard cap on recursive removeDir depth — defends against symlink/mountpoint cycles. */
  private static readonly REMOVE_DIR_MAX_DEPTH = 64;
  /** Hard cap on entries visited across the whole tree — defends against fan-out. */
  private static readonly REMOVE_DIR_MAX_ENTRIES = 100_000;
  private static readonly REMOVE_DIR_BATCH_SIZE = 5;

  private async removeDir(
    sftp: SFTPWrapper,
    dirPath: string,
    runRequest: <T>(request: () => Promise<T>) => Promise<T>,
    depth = 0,
    visited = { count: 0 },
  ): Promise<void> {
    if (depth > SftpManager.REMOVE_DIR_MAX_DEPTH) {
      throw new SftpTransferError(
        `Refusing to recurse into ${dirPath}: max depth ${SftpManager.REMOVE_DIR_MAX_DEPTH} exceeded (possible symlink loop)`,
      );
    }
    if (visited.count > SftpManager.REMOVE_DIR_MAX_ENTRIES) {
      throw new SftpTransferError(
        `Refusing to continue: visited entries exceed ${SftpManager.REMOVE_DIR_MAX_ENTRIES} (suspected mount/loop)`,
      );
    }

    const entries = await runRequest(
      () =>
        new Promise<{ filename: string; attrs: { mode: number } }[]>((resolve, reject) => {
          sftp.readdir(dirPath, (err, list) => {
            if (err) return reject(err);
            resolve(
              list.map((item) => ({ filename: item.filename, attrs: { mode: item.attrs.mode } })),
            );
          });
        }),
    );

    // Refuse before deleting anything in this directory. The per-entry check
    // below only tripped *after* ~100k unlinks had already run, so a "suspected
    // loop" still deleted everything up to the cap.
    if (visited.count + entries.length > SftpManager.REMOVE_DIR_MAX_ENTRIES) {
      throw new SftpTransferError(
        `Refusing to continue: visited entries exceed ${SftpManager.REMOVE_DIR_MAX_ENTRIES} (suspected mount/loop)`,
      );
    }

    const errors: Error[] = [];
    for (let i = 0; i < entries.length; i += SftpManager.REMOVE_DIR_BATCH_SIZE) {
      const batch = entries.slice(i, i + SftpManager.REMOVE_DIR_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async (entry) => {
          visited.count++;
          if (visited.count > SftpManager.REMOVE_DIR_MAX_ENTRIES) {
            throw new SftpTransferError(
              `Refusing to continue: visited entries exceed ${SftpManager.REMOVE_DIR_MAX_ENTRIES} (suspected mount/loop)`,
            );
          }
          const fullPath = dirPath === '/' ? `/${entry.filename}` : `${dirPath}/${entry.filename}`;
          // readdir on most servers returns lstat-style modes (no symlink follow), so
          // entry.attrs.mode reflects the link itself. Symlinks are unlinked, never recursed.
          const fileType = entry.attrs.mode & 0o170000;
          const isSymlink = fileType === 0o120000;
          const isDir = fileType === 0o40000;
          if (isDir && !isSymlink) {
            await this.removeDir(sftp, fullPath, runRequest, depth + 1, visited);
          } else {
            await runRequest(
              () =>
                new Promise<void>((resolve, reject) => {
                  sftp.unlink(fullPath, (err) => (err ? reject(err) : resolve()));
                }),
            );
          }
        }),
      );
      for (const res of results) {
        if (res.status === 'rejected') {
          errors.push(res.reason instanceof Error ? res.reason : new Error(String(res.reason)));
        }
      }
    }

    if (errors.length > 0) {
      // Non-null: length check above guarantees index 0 exists.
      throw new SftpTransferError(
        `Failed to remove directory ${dirPath}: ${errors.length} entry/entries failed (${errors[0]!.message})`,
      );
    }

    await runRequest(
      () =>
        new Promise<void>((resolve, reject) => {
          sftp.rmdir(dirPath, (err) => (err ? reject(err) : resolve()));
        }),
    );
  }

  async readFile(
    sessionId: string,
    remotePath: string,
    maxSize?: number,
  ): Promise<{ content: string; encoding: 'utf-8' | 'base64' }> {
    const limit = Math.min(maxSize || LIMITS.MAX_PREVIEW_BYTES, LIMITS.MAX_PREVIEW_BYTES);
    return this.runOp(sessionId, 'readFile', (sftp) => {
      return new Promise<{ content: string; encoding: 'utf-8' | 'base64' }>((resolve, reject) => {
        let settled = false;
        let activeStream: ReturnType<SFTPWrapper['createReadStream']> | null = null;
        const settle = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          if (activeStream && !activeStream.destroyed) {
            try {
              activeStream.destroy();
            } catch {
              // ignore
            }
          }
          fn();
        };

        sftp.stat(remotePath, (err, stats) => {
          if (err) return settle(() => reject(err));
          if (stats.size > limit) {
            return settle(() =>
              reject(
                new SftpTransferError(
                  `File too large to preview: ${stats.size} bytes (max ${limit}). Download it instead.`,
                ),
              ),
            );
          }

          const chunks: Buffer[] = [];
          let received = 0;
          const stream = sftp.createReadStream(remotePath);
          activeStream = stream;
          // stat() size is not a bound: /dev/zero, /dev/urandom and /proc
          // entries report 0 and then stream without end. Count what actually
          // arrives and stop at the limit instead of buffering until timeout.
          stream.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received > limit) {
              settle(() =>
                reject(
                  new SftpTransferError(
                    `File exceeds the ${limit}-byte preview limit while reading (it may be a device or special file). Download it instead.`,
                  ),
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          stream.on('end', () =>
            settle(() => {
              const buffer = Buffer.concat(chunks);
              const ext = remotePath.split('.').pop()?.toLowerCase() || '';
              const isBinary = BINARY_PREVIEW_EXTENSIONS.has(ext);
              resolve({
                content: buffer.toString(isBinary ? 'base64' : 'utf-8'),
                encoding: isBinary ? 'base64' : 'utf-8',
              });
            }),
          );
          stream.on('error', (err: Error) => settle(() => reject(err)));
          stream.on('close', () => {
            settle(() => reject(new SshConnectionError('SFTP stream closed before completion')));
          });
        });
      });
    });
  }

  async writeFile(sessionId: string, remotePath: string, content: string): Promise<void> {
    assertEditableText(content);
    const controller = new AbortController();
    try {
      await this.runOp(sessionId, 'writeFile', async (sftp) => {
        // Match readFile's symlink semantics: save the target, not the link.
        const target = await new Promise<string>((resolve, reject) => {
          sftp.realpath(remotePath, (error, resolved) => {
            if (!error) resolve(resolved);
            else if ((error as { code?: number }).code === 2) resolve(remotePath);
            else reject(error);
          });
        });
        const temp = posix.join(posix.dirname(target), `${PARTIAL_UPLOAD_SUFFIX}-${randomUUID()}`);
        let mode = 0o600;
        try {
          const stats = await new Promise<import('ssh2').Stats>((resolve, reject) => {
            sftp.stat(target, (error, stats) => (error ? reject(error) : resolve(stats)));
          });
          if (!stats.isFile()) throw new SftpTransferError('Destination must be a regular file');
          mode = stats.mode & 0o777;
        } catch (error) {
          if ((error as { code?: number }).code !== 2) throw error;
        }
        if (controller.signal.aborted) throw new AbortError('Save timed out');
        const source = Readable.from([Buffer.from(content, 'utf8')]);
        const sink = sftp.createWriteStream(temp, { flags: 'wx', mode: 0o600 });
        let owned = false;
        sink.once('open', () => {
          owned = true;
        });
        const discard = async () => {
          if (!owned) return;
          owned = false;
          await unlinkBestEffort(sftp, temp);
        };
        try {
          await runPipeTransfer({
            source,
            sink,
            signal: controller.signal,
            total: Buffer.byteLength(content, 'utf8'),
            onStep: () => {},
            isComplete: () => sink.writableFinished,
            discardPartial: discard,
            abortCleanupDelayMs: getTransferTunables().abortCleanupDelayMs,
          });
          if (controller.signal.aborted) throw new AbortError('Save timed out');
          await new Promise<void>((resolve, reject) =>
            sftp.chmod(temp, mode, (error) => {
              if (error && (error as { code?: number }).code !== 8) reject(error);
              else resolve(); // Unsupported chmod: retain the private temporary-file mode.
            }),
          );
          if (controller.signal.aborted) throw new AbortError('Save timed out');
          await this.publishUploadedFile(sftp, temp, target);
          owned = false;
        } catch (error) {
          await discard();
          throw error;
        }
      });
    } catch (error) {
      controller.abort();
      throw error;
    }
  }

  async statSize(sessionId: string, remotePath: string): Promise<number> {
    return this.runOp(sessionId, 'stat', (sftp) => {
      return new Promise<number>((resolve, reject) => {
        sftp.stat(remotePath, (err, stats) => (err ? reject(err) : resolve(stats.size)));
      });
    });
  }

  async stat(sessionId: string, remotePath: string) {
    return this.runOp(sessionId, 'stat', (sftp) => {
      return new Promise<{
        size: number;
        mode: number;
        modifiedAt: number;
        uid: number;
        gid: number;
        isDirectory: boolean;
        isSymlink: boolean;
        permissions: string;
      }>((resolve, reject) => {
        sftp.stat(remotePath, (err, stats) => {
          if (err) return reject(err);
          const fileType = stats.mode & 0o170000;
          resolve({
            size: stats.size,
            mode: stats.mode,
            modifiedAt: stats.mtime,
            uid: stats.uid,
            gid: stats.gid,
            isDirectory: fileType === 0o040000,
            isSymlink: fileType === 0o120000,
            permissions: formatPermissions(stats.mode),
          });
        });
      });
    });
  }

  /**
   * Stream-based download with abort support.
   * On abort, partial local file is removed.
   */
  async streamDownload(
    sessionId: string,
    remotePath: string,
    localPath: string,
    onStep: StepCallback,
    signal: AbortSignal,
  ): Promise<void> {
    const gen = this.acquireLease(sessionId);
    try {
      return await this._streamDownload(sessionId, remotePath, localPath, onStep, signal);
    } finally {
      this.releaseLease(sessionId, gen);
    }
  }

  private async _streamDownload(
    sessionId: string,
    remotePath: string,
    localPath: string,
    onStep: StepCallback,
    signal: AbortSignal,
  ): Promise<void> {
    const sftp = await this.getSftp(sessionId);
    let total = 0;
    let remoteMtimeSec: number | null = null;
    try {
      const stats = await withTimeout(
        new Promise<{ size: number; mtime: number }>((resolve, reject) => {
          sftp.stat(remotePath, (err, st) => (err ? reject(err) : resolve(st)));
        }),
        LIMITS.STORAGE_OP_TIMEOUT_MS,
        'sftp:download-stat',
        signal,
      );
      total = stats.size;
      remoteMtimeSec = stats.mtime;
    } catch {
      if (signal.aborted) throw new AbortError('Transfer cancelled');
      // Size unknown. Progress will lack a denominator.
    }

    // One snapshot per transfer instead of three synchronous sqlite reads.
    const { chunkSize, concurrency, highWaterMark, abortCleanupDelayMs } = getTransferTunables();

    const readStream = sftp.createReadStream(remotePath, {
      chunkSize,
      concurrency,
      highWaterMark,
    } as unknown as ReadStreamOptions);

    await runPipeDownloadToFile({
      source: readStream,
      localPath,
      confined: true,
      modifiedAt: remoteMtimeSec ?? undefined,
      signal,
      total,
      onStep,
      abortCleanupDelayMs,
      highWaterMark,
    });
  }

  /**
   * Stream-based upload with abort support.
   * On abort, the partial remote file is removed.
   */
  async streamUpload(
    sessionId: string,
    localPath: string,
    remotePath: string,
    onStep: StepCallback,
    signal: AbortSignal,
  ): Promise<void> {
    const gen = this.acquireLease(sessionId);
    try {
      return await this._streamUpload(sessionId, localPath, remotePath, onStep, signal);
    } finally {
      this.releaseLease(sessionId, gen);
    }
  }

  private async _streamUpload(
    sessionId: string,
    localPath: string,
    remotePath: string,
    onStep: StepCallback,
    signal: AbortSignal,
  ): Promise<void> {
    const sftp = await this.getSftp(sessionId);
    const { handle, stats } = await openUploadSource(localPath, signal);
    const total = stats.size;
    const localMtimeSec = Math.floor(stats.mtimeMs / 1000);
    try {
      const { chunkSize, concurrency, highWaterMark, abortCleanupDelayMs } = getTransferTunables();
      const tempRemotePath = posix.join(
        posix.dirname(remotePath),
        `${PARTIAL_UPLOAD_SUFFIX}-${randomUUID()}`,
      );

      const readStream = handle.createReadStream({ highWaterMark, autoClose: false });
      try {
        let ownsTemp = false;
        const writeStream = sftp.createWriteStream(tempRemotePath, {
          chunkSize,
          concurrency,
          highWaterMark,
          flags: 'wx',
          mode: 0o600,
        } as unknown as WriteStreamOptions);
        writeStream.once('open', () => {
          ownsTemp = true;
        });
        await runPipeTransfer({
          source: readStream,
          sink: writeStream,
          signal,
          total,
          onStep,
          // Once all writes finish, publish even if cancellation arrives late.
          isComplete: () => writeStream.writableFinished,
          discardPartial: async () => {
            if (ownsTemp) await unlinkBestEffort(sftp, tempRemotePath);
          },
          abortCleanupDelayMs,
        });

        // Only reached once the upload genuinely succeeded — publish it. A crash
        // or dropped connection before this point leaves only the harmless temp
        // file behind; `remotePath` (and any existing file there) is never
        // touched until the new content is fully on the remote.
        try {
          await this.publishUploadedFile(sftp, tempRemotePath, remotePath);
        } catch (err) {
          await unlinkBestEffort(sftp, tempRemotePath);
          throw err;
        }

        // Carry the local mtime over, as `scp -p` / `rsync -t` do. Without it the
        // remote copy is always "newer" than its source, so Folder Sync reported
        // every uploaded file as modified again and bi-directional sync pulled it
        // straight back down. Best-effort: some servers refuse setstat.
        await withTimeout(
          this.setRemoteMtime(sftp, remotePath, localMtimeSec),
          LIMITS.STORAGE_OP_TIMEOUT_MS,
          'sftp:preserve-mtime',
        ).catch((err) => log.debug('[SFTP] Could not preserve upload mtime:', err));
      } finally {
        readStream.destroy();
      }
    } finally {
      await handle.close();
    }
  }

  private setRemoteMtime(sftp: SFTPWrapper, remotePath: string, mtimeSec: number): Promise<void> {
    return new Promise<void>((resolve) => {
      try {
        sftp.utimes(remotePath, mtimeSec, mtimeSec, (err) => {
          if (err) log.debug(`[SFTP] Could not preserve mtime on ${remotePath}: ${err.message}`);
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  /**
   * Rename a fully-uploaded temp file into place, overwriting any existing
   * file at `destPath` — the common case when re-uploading an updated file.
   *
   * Prefers the OpenSSH `posix-rename` extension, which (unlike plain SFTP
   * rename) atomically replaces an existing destination. Plain SFTP v3
   * rename fails outright if `destPath` already exists on servers without
   * that extension, so the fallback moves the existing file aside first
   * rather than deleting it outright — if the final rename then fails for
   * any reason, the original is restored instead of being lost.
   */
  private async publishUploadedFile(
    sftp: SFTPWrapper,
    tempPath: string,
    destPath: string,
  ): Promise<void> {
    const operation = <T>(promise: Promise<T>) =>
      withTimeout(promise, LIMITS.STORAGE_OP_TIMEOUT_MS, 'sftp:publish-upload');
    const rename = (source: string, destination: string) =>
      operation(
        new Promise<void>((resolve, reject) => {
          sftp.rename(source, destination, (err) => (err ? reject(err) : resolve()));
        }),
      );

    try {
      await operation(
        new Promise<void>((resolve, reject) => {
          sftp.ext_openssh_rename(tempPath, destPath, (err) => (err ? reject(err) : resolve()));
        }),
      );
      return;
    } catch (error) {
      if (error instanceof TimeoutError) throw error;
    }

    let renameError: unknown;
    try {
      await rename(tempPath, destPath);
      return;
    } catch (error) {
      if (error instanceof TimeoutError) throw error;
      renameError = error;
    }

    const isRegular = await operation(
      new Promise<boolean>((resolve) => {
        sftp.lstat(destPath, (err, attrs) => resolve(!err && attrs.isFile()));
      }),
    );
    if (!isRegular) throw renameError;

    const backupPath = `${tempPath}.bak`;
    try {
      await rename(destPath, backupPath);
    } catch (error) {
      if (error instanceof TimeoutError) {
        throw new SftpTransferError(
          `Could not confirm backup. Check ${destPath} and ${backupPath}`,
        );
      }
      throw renameError;
    }
    try {
      await rename(tempPath, destPath);
    } catch (error) {
      if (error instanceof TimeoutError) {
        throw new SftpTransferError(
          `Could not confirm upload. Check ${destPath} and ${backupPath}`,
        );
      }
      try {
        await rename(backupPath, destPath);
      } catch {
        throw new SftpTransferError(
          `Could not confirm restoration. Check ${destPath} and ${backupPath}`,
        );
      }
      throw error;
    }
    await unlinkBestEffort(sftp, backupPath);
  }

  // Download()/upload() removed from this class. They were one-line
  // delegations to transferQueue.enqueue(...) and forced sftp-manager to
  // import transferQueue, which in turn imports sftp-manager — a cycle.
  // The IPC layer now calls transferQueue.enqueue directly.
}

export const sftpManager = new SftpManager();
