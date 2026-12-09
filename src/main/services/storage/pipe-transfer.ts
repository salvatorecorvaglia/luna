import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, unlink, utimes } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { AbortError } from '../../lib/errors';
import log from '../../lib/logger';
import { openDestinationDirectory } from './destination-directory';
import type { StepCallback } from './types';

/**
 * Shared skeleton for a stream-piped, abortable transfer.
 *
 * SFTP download, SFTP upload and S3 download each hand-rolled the same
 * ~40-line body: a settle-once guard, an abort listener that has to be
 * removed on every exit path, a "did the abort lose the race against
 * completion" check, progress accounting, and error wiring on both streams.
 * Three copies meant three chances to get the ordering subtly wrong — and
 * they had already drifted (one resolved on `finish`, one on `close`; one
 * removed the abort listener before cleanup, one after).
 *
 * The genuinely provider-specific parts are the two callbacks: what counts as
 * "already complete", and how to discard a partial artifact.
 *
 * Note that S3 *upload* is not expressed here — it goes through the AWS SDK's
 * `Upload` helper rather than a pipe, so it has no source/sink pair to wire.
 */

export interface PipeTransferOptions {
  /** ssh2 ReadStream, fs.ReadStream and the S3 SDK body all extend Readable. */
  source: Readable;
  /** ssh2 WriteStream and fs.WriteStream both extend Writable. */
  sink: Writable;
  signal: AbortSignal;
  /** Expected byte count, or 0 when the size could not be determined up front. */
  total: number;
  onStep: StepCallback;
  /**
   * True once the payload is fully committed at the destination. An abort
   * that lands after this must resolve rather than destroy a finished
   * artifact — the race is real and costs the user a completed transfer.
   */
  isComplete(): boolean;
  /**
   * Remove the partial artifact. Called after both streams are destroyed and
   * the settle delay has elapsed. Implementations own their own "actually, it
   * did finish" guard, because the check differs by provider (on-disk size for
   * a download, a close flag for an upload).
   */
  discardPartial(): Promise<void>;
  /**
   * Grace period after `destroy()` before discarding, so an in-flight write
   * doesn't race the unlink. See SFTP_ABORT_CLEANUP_DELAY_MS.
   */
  abortCleanupDelayMs: number;
  /**
   * Sink event that signals completion. Defaults to 'close'.
   *
   * 'close' rather than 'finish' matters for fs write streams: 'finish' only
   * means the writable side ended, while the file descriptor may still be
   * open, so a caller that immediately stat()s the file can see a short read.
   */
  completionEvent?: 'close' | 'finish';
  /**
   * Translate a source-stream error before it is rejected. S3 needs this to
   * keep its errors classified (`wrapS3Error`); SFTP passes them through.
   * Sink errors are never mapped — those are local filesystem failures and
   * should surface with their original `code`.
   */
  mapSourceError?: (err: Error) => Error;
}

export function runPipeTransfer(options: PipeTransferOptions): Promise<void> {
  const {
    source,
    sink,
    signal,
    total,
    onStep,
    isComplete,
    discardPartial,
    abortCleanupDelayMs,
    completionEvent = 'close',
    mapSourceError = (err) => err,
  } = options;

  const cleanup = async (): Promise<void> => {
    const closed = [source, sink].map(
      (stream) =>
        new Promise<void>((resolve) => {
          if (stream.closed) {
            resolve();
            return;
          }
          const done = () => {
            if (!stream.closed && !(stream as { isClosed?: boolean }).isClosed) return;
            stream.off('close', done);
            stream.off('error', done);
            resolve();
          };
          stream.on('close', done);
          stream.on('error', done);
        }),
    );
    source.destroy();
    sink.destroy();
    await Promise.all(closed);
    await new Promise<void>((resolve) => setTimeout(resolve, abortCleanupDelayMs));
    await discardPartial();
  };

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let transferred = 0;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn();
    };

    const failWith = (err: Error): void => {
      settle(() => {
        // `.finally()` re-throws whatever cleanup rejected with, and nothing
        // is chained after this — so a failing discard surfaced as an
        // unhandled rejection, which this process answers with exit(1).
        // Swallow it: the caller needs the *transfer's* error, and a failed
        // cleanup is a log line, not a reason to lose the real cause.
        void cleanup()
          .catch((cleanupErr) => {
            log.warn('[transfer] cleanup after failure did not complete:', cleanupErr);
          })
          .finally(() => reject(err));
      });
    };

    function onAbort(): void {
      if (isComplete()) {
        // Bytes finished, but the destination may still be closing its handle.
        if (sink.closed) settle(() => resolve());
        return;
      }
      failWith(new AbortError('Transfer cancelled'));
    }

    source.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      transferred += chunk.length;
      onStep(transferred, chunk.length, total);
    });

    source.on('error', (err: Error) => failWith(mapSourceError(err)));
    sink.on('error', (err: Error) => failWith(err));
    source.on('close', () => {
      if (!source.readableEnded) failWith(new Error('Transfer source closed before completion'));
    });
    sink.on(completionEvent, () => {
      if (!sink.writableFinished)
        failWith(new Error('Transfer destination closed before completion'));
      else settle(() => resolve());
    });

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    source.pipe(sink);
  });
}

/** Temporary names are unique per transfer; existing siblings are never removed. */
const PARTIAL_DOWNLOAD_SUFFIX = '.luna-partial';

export interface PipeDownloadToFileOptions {
  source: Readable;
  /** Real destination path. The download writes to a unique sibling until it succeeds. */
  localPath: string;
  confined?: boolean;
  modifiedAt?: number;
  signal: AbortSignal;
  total: number;
  onStep: StepCallback;
  abortCleanupDelayMs: number;
  /** Passed straight through to `fs.createWriteStream` for the temp file. */
  highWaterMark?: number;
  mapSourceError?: (err: Error) => Error;
}

/**
 * SFTP and S3 downloads both wrote straight to `localPath`, so a hard crash
 * (OOM kill, force-quit, power loss) mid-transfer left a partial file sitting
 * at the real destination with nothing to distinguish it from a completed
 * download — and if that download was overwriting an existing file, the
 * original was already truncated away by the time the crash happened.
 *
 * This writes to a temp file next to the destination and only renames it
 * into place after the transfer genuinely succeeds, so `localPath` — and
 * whatever was already there — is untouched until the new content is fully
 * on disk.
 */
export async function runPipeDownloadToFile(options: PipeDownloadToFileOptions): Promise<void> {
  const {
    source,
    localPath,
    signal,
    total,
    onStep,
    abortCleanupDelayMs,
    highWaterMark,
    mapSourceError,
  } = options;
  const ignoreOpeningError = () => {};
  source.on('error', ignoreOpeningError);
  const directory = await openDestinationDirectory(localPath, options.confined)
    .catch((error) => {
      source.destroy();
      throw error;
    })
    .finally(() => source.off('error', ignoreOpeningError));
  try {
    if (source.errored) throw source.errored;
    const tempPath = directory.path(`${PARTIAL_DOWNLOAD_SUFFIX}-${randomUUID()}`);
    let ownsTemp = false;
    const writeStream = createWriteStream(tempPath, { highWaterMark, flags: 'wx', mode: 0o600 });
    writeStream.once('open', () => {
      ownsTemp = true;
    });

    await runPipeTransfer({
      source,
      sink: writeStream,
      signal,
      total,
      onStep,
      // An abort landing microseconds after the last byte hit disk must not
      // discard a temp file that is already complete.
      isComplete: () => writeStream.writableFinished,
      discardPartial: async () => {
        if (!ownsTemp) return;
        // Always removed on this path. A size-based "it's complete, keep it"
        // guard used to live here, but the transfer still rejects as cancelled
        // afterwards, so the rename below never ran and the full-size temp file
        // was simply orphaned next to the destination.
        await unlink(tempPath).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') {
            log.warn(`[transfer] Failed to remove partial download ${tempPath}:`, err.message);
          }
        });
      },
      abortCleanupDelayMs,
      mapSourceError,
    });

    // Only reached once the transfer genuinely succeeded — publish it.
    try {
      if (options.modifiedAt !== undefined) {
        const mtime = options.modifiedAt;
        await utimes(tempPath, mtime, mtime).catch((error) =>
          log.debug('[transfer] Could not preserve download timestamp:', error),
        );
      }
      await directory.assertCurrent();
      await rename(tempPath, directory.path(basename(localPath)));
    } catch (err) {
      await unlink(tempPath).catch(() => {
        // best-effort — the rename error is the one that matters to the caller
      });
      throw err;
    }
  } finally {
    await directory.close();
  }
}
