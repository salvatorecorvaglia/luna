import type { Readable } from 'node:stream';
import {
  type BucketLocationConstraint,
  type CommonPrefix,
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type HeadObjectCommandOutput,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BINARY_PREVIEW_EXTENSIONS, IPC, LIMITS } from '@shared/constants';
import type { StorageEntry, StorageStatResult } from '@shared/types/storage-provider';
import { getRuntimeNumber, getTransferTunables } from '../../config/runtime';
import { AbortError, S3StorageError } from '../../lib/errors';
import log from '../../lib/logger';
import { assertEditableText } from '../../lib/validate';
import { TimeoutError, withTimeout } from '../../lib/with-timeout';
import { emitToRenderer } from '../emit';
import { runPipeDownloadToFile } from '../storage/pipe-transfer';
import type { StepCallback, StorageProvider } from '../storage/types';
import { openUploadSource } from '../storage/upload-source';
import { buildS3ClientConfig, objectToEntry, prefixToEntry, wrapS3Error } from './s3-helpers';
import { parseS3Path } from './s3-paths';

interface S3Session {
  client: S3Client;
  connectionId: string;
  connectionName: string;
  customEndpoint: boolean;
  region: string;
  /** Optional default bucket — when set, the renderer typically opens here. */
  defaultBucket?: string;
}

export interface S3SessionOptions {
  connectionId: string;
  connectionName: string;
  endpoint?: string;
  region?: string;
  forcePathStyle?: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  defaultBucket?: string;
}

/**
 * Marker used by mkdir() to create a "folder" — S3 has no directories so we
 * write a zero-byte object whose key ends with `/`. The console + most tools
 * recognise this convention.
 */
const FOLDER_MARKER_SUFFIX = '/';

class S3StorageProvider implements StorageProvider {
  readonly kind = 's3' as const;
  private sessions = new Map<string, S3Session>();

  openSession(sessionId: string, opts: S3SessionOptions): void {
    // Re-opening the same sessionId replaced the entry without destroying the
    // client it displaced, leaking its socket pool and keep-alive agents. The
    // 64-session cap in s3.ipc.ts only counts *new* ids, so a reconnect walked
    // straight into this. ssh-manager.connect() handles the equivalent case;
    // this is the same shape.
    this.closeSession(sessionId);

    const client = new S3Client(
      buildS3ClientConfig({
        region: opts.region,
        endpoint: opts.endpoint,
        forcePathStyle: opts.forcePathStyle,
        credentials: {
          accessKeyId: opts.accessKeyId,
          secretAccessKey: opts.secretAccessKey,
          sessionToken: opts.sessionToken,
        },
      }),
    );
    this.sessions.set(sessionId, {
      client,
      connectionId: opts.connectionId,
      connectionName: opts.connectionName,
      customEndpoint: Boolean(opts.endpoint),
      region: opts.region || 'us-east-1',
      defaultBucket: opts.defaultBucket,
    });
  }

  closeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      try {
        session.client.destroy();
      } catch {
        // ignore double-destroy
      }
      this.sessions.delete(sessionId);
    }
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /**
   * Destroy every client. Called from `before-quit`: the shutdown sequence
   * cancelled transfers, disposed SFTP timers, disconnected SSH and killed
   * PTYs, but left S3 clients — and their sockets — open.
   */
  disposeAll(): void {
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.closeSession(sessionId);
    }
  }

  /** Number of open sessions — used to cap concurrent connects. */
  sessionCount(): number {
    return this.sessions.size;
  }

  async getPresignedUrl(sessionId: string, path: string, expiresSec: number): Promise<string> {
    const client = this.requireClient(sessionId);
    const { bucket, key } = parseS3Path(path);
    const command = new GetObjectCommand({
      Bucket: bucket ?? undefined,
      Key: key ?? undefined,
    });
    // biome-ignore lint/suspicious/noExplicitAny: SDK version mismatch
    return getSignedUrl(client as any, command as any, { expiresIn: expiresSec });
  }

  private requireClient(sessionId: string): S3Client {
    const s = this.sessions.get(sessionId);
    if (!s) throw new S3StorageError(`S3 session not found: ${sessionId}`);
    return s.client;
  }

  private async runOp<T>(
    sessionId: string,
    op: string,
    fn: (client: S3Client) => Promise<T>,
    timeoutMs: number = LIMITS.STORAGE_OP_TIMEOUT_MS,
  ): Promise<T> {
    const client = this.requireClient(sessionId);
    // withTimeout only stops *waiting*. The SDK call kept running, so a
    // "timed out" prefix delete went on deleting in the background and a
    // timed-out listing kept paginating. Every request made through this
    // scoped client carries the controller's signal, and the timeout aborts it
    // — a multi-request op stops at its next request.
    const controller = new AbortController();
    const scoped = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'send') {
          return (command: unknown, options?: Record<string, unknown>) =>
            // biome-ignore lint/suspicious/noExplicitAny: generic passthrough of SDK command types
            (target.send as any)(command, { ...options, abortSignal: controller.signal });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    try {
      return await withTimeout(fn(scoped), timeoutMs, `s3:${op}`);
    } catch (err) {
      if (err instanceof TimeoutError) {
        controller.abort();
        throw new S3StorageError(`S3 ${op} operation timed out after ${timeoutMs}ms`, err);
      }
      throw err;
    }
  }

  async list(sessionId: string, path: string, requireComplete = false): Promise<StorageEntry[]> {
    return this.runOp(sessionId, 'list', async (client) => {
      const { bucket, key } = parseS3Path(path);
      // Captured outside the closure so the truncation guard at the bottom
      // can fire one event after pagination, regardless of which call shape
      // hit the cap. Kept off the runtime path for the root-listing case
      // (which returns at most a few thousand buckets) by never assigning.
      let truncated = false;

      if (!bucket) {
        // Root: list buckets.
        try {
          const out = await client.send(new ListBucketsCommand({}));
          const now = Math.floor(Date.now() / 1000);
          return (out.Buckets ?? []).map((b) => ({
            name: b.Name ?? '',
            path: `/${b.Name ?? ''}`,
            size: 0,
            modifiedAt: b.CreationDate ? Math.floor(b.CreationDate.getTime() / 1000) : now,
            isDirectory: true,
            isSymlink: false,
            isPrefix: true,
          }));
        } catch (err) {
          throw wrapS3Error('list-buckets', err);
        }
      }

      // List objects + common prefixes within `bucket` at `key/` (or root).
      const prefix = key ? (key.endsWith('/') ? key : `${key}/`) : '';
      const entries: StorageEntry[] = [];
      let ContinuationToken: string | undefined;
      try {
        outer: do {
          const out = await client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              Prefix: prefix,
              Delimiter: '/',
              ContinuationToken,
            }),
          );
          for (const cp of out.CommonPrefixes ?? []) {
            const full = cp.Prefix ?? '';
            // strip the listing prefix and the trailing slash
            const name = full.slice(prefix.length).replace(/\/$/, '');
            if (!name) continue;
            // Check the cap *before* pushing so a single S3 page (up to 1000
            // CommonPrefixes + 1000 Contents) can't blow past the limit. The
            // previous post-loop check let entries.length overshoot by up to
            // one full page on a fan-out prefix.
            if (entries.length >= LIMITS.MAX_S3_LIST_ENTRIES) {
              truncated = true;
              break outer;
            }
            entries.push(prefixToEntry(bucket, full, name));
          }
          for (const obj of out.Contents ?? []) {
            // Skip the folder-marker key itself (matches the listing prefix).
            if (obj.Key === prefix) continue;
            const name = (obj.Key ?? '').slice(prefix.length);
            if (!name) continue;
            // Treat trailing-slash markers as prefix entries to avoid showing
            // them as zero-byte files alongside the prefix they represent.
            if (name.endsWith('/')) continue;
            if (entries.length >= LIMITS.MAX_S3_LIST_ENTRIES) {
              truncated = true;
              break outer;
            }
            entries.push(objectToEntry(bucket, obj, name));
          }
          ContinuationToken = out.IsTruncated ? out.NextContinuationToken : undefined;
        } while (ContinuationToken);
      } catch (err) {
        throw wrapS3Error('list-objects', err);
      }
      if (truncated) {
        if (requireComplete) {
          throw new S3StorageError(
            'Folder comparison requires a complete listing. Choose a narrower prefix.',
          );
        }
        // The renderer otherwise sees a normal list and has no way to know
        // the bucket had more entries beyond the cap. Surface a structured
        // event so the SFTP/S3 file pane can show a "results truncated"
        // badge instead of silently misleading the user.
        emitToRenderer(IPC.STORAGE_LIST_TRUNCATED, {
          sessionId,
          path,
          returned: entries.length,
          limit: LIMITS.MAX_S3_LIST_ENTRIES,
        });
        log.warn(
          `[S3] list-objects truncated at ${LIMITS.MAX_S3_LIST_ENTRIES} entries for ${bucket}/${key}`,
        );
      }
      return entries;
    });
  }

  async stat(sessionId: string, path: string): Promise<StorageStatResult> {
    return this.runOp(sessionId, 'stat', async (client) => {
      const { bucket, key } = parseS3Path(path);
      if (!bucket) {
        return { size: 0, modifiedAt: 0, isDirectory: true, isSymlink: false };
      }
      if (!key) {
        // bucket root — treat as directory
        return { size: 0, modifiedAt: 0, isDirectory: true, isSymlink: false };
      }
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return {
          size: out.ContentLength ?? 0,
          modifiedAt: out.LastModified ? Math.floor(out.LastModified.getTime() / 1000) : 0,
          isDirectory: false,
          isSymlink: false,
        };
      } catch (err) {
        // Maybe it's a prefix (logical directory) — verify with a 1-key list.
        try {
          const probe = await client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              Prefix: key.endsWith('/') ? key : `${key}/`,
              MaxKeys: 1,
            }),
          );
          if ((probe.KeyCount ?? 0) > 0) {
            return { size: 0, modifiedAt: 0, isDirectory: true, isSymlink: false };
          }
        } catch {
          // fall through to throw the original head error
        }
        throw wrapS3Error('stat', err);
      }
    });
  }

  async statSize(sessionId: string, path: string): Promise<number> {
    return this.runOp(sessionId, 'stat-size', async (client) => {
      const { bucket, key } = parseS3Path(path);
      if (!bucket || !key) return 0;
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return out.ContentLength ?? 0;
      } catch (err) {
        throw wrapS3Error('stat-size', err);
      }
    });
  }

  async mkdir(sessionId: string, path: string): Promise<void> {
    return this.runOp(sessionId, 'mkdir', async (client) => {
      const { bucket, key } = parseS3Path(path);
      if (!bucket) {
        throw new S3StorageError('Cannot create a directory at the root — create a bucket instead');
      }
      if (!key) {
        // top-level: create the bucket itself
        try {
          const region = this.sessions.get(sessionId)?.region ?? 'us-east-1';
          const location =
            !this.sessions.get(sessionId)?.customEndpoint && region !== 'us-east-1'
              ? { LocationConstraint: region as BucketLocationConstraint }
              : undefined;
          await client.send(
            new CreateBucketCommand({
              Bucket: bucket,
              ...(location && { CreateBucketConfiguration: location }),
            }),
          );
        } catch (err) {
          throw wrapS3Error('create-bucket', err);
        }
        return;
      }
      const markerKey = key.endsWith(FOLDER_MARKER_SUFFIX) ? key : `${key}${FOLDER_MARKER_SUFFIX}`;
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: markerKey, Body: '' }));
      } catch (err) {
        throw wrapS3Error('mkdir', err);
      }
    });
  }

  async rename(sessionId: string, oldPath: string, newPath: string): Promise<void> {
    return this.runOp(sessionId, 'rename', async (client) => {
      const a = parseS3Path(oldPath);
      const b = parseS3Path(newPath);
      if (!a.bucket || !b.bucket) {
        throw new S3StorageError('Cannot rename buckets — create a new bucket and copy contents');
      }
      if (!a.key && !b.key) {
        throw new S3StorageError('Bucket-level rename is not supported');
      }
      if (!a.key || !b.key) {
        // Only one side names an object: that is "move a bucket into a key" or
        // the reverse, neither of which CopyObject can express.
        throw new S3StorageError('Cannot rename between a bucket and an object key');
      }
      if (a.bucket === b.bucket && a.key === b.key) return;
      if (a.key.endsWith('/')) {
        // A "folder" is a key prefix, not an object. CopyObject on the prefix
        // failed with an opaque NoSuchKey; say what's actually unsupported.
        throw new S3StorageError(
          'Renaming folders is not supported on S3 — it would mean copying every object under the prefix.',
        );
      }
      try {
        // RFC 3986 URL encoding for S3 CopySource header segments
        const encodedKey = a.key
          .split('/')
          .map((segment) =>
            encodeURIComponent(segment).replace(
              /[!'()*]/g,
              (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
            ),
          )
          .join('/');
        await client.send(
          new CopyObjectCommand({
            Bucket: b.bucket,
            Key: b.key,
            IfNoneMatch: '*',
            CopySource: `/${a.bucket}/${encodedKey}`,
          }),
        );
        try {
          await client.send(new DeleteObjectCommand({ Bucket: a.bucket, Key: a.key }));
        } catch (error) {
          throw new S3StorageError(
            'Object copied, but source deletion failed. Both paths may still exist.',
            error,
          );
        }
      } catch (err) {
        throw wrapS3Error('rename', err);
      }
    });
  }

  async remove(sessionId: string, path: string, isDirectory: boolean): Promise<void> {
    return this.runOp(sessionId, 'remove', async (client) => {
      const { bucket, key } = parseS3Path(path);
      if (!bucket) throw new S3StorageError('Cannot delete the root');

      if (!key) {
        // bucket-level delete: must be empty
        try {
          await client.send(new DeleteBucketCommand({ Bucket: bucket }));
        } catch (err) {
          throw wrapS3Error('delete-bucket', err);
        }
        return;
      }

      if (!isDirectory) {
        try {
          await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        } catch (err) {
          throw wrapS3Error('delete-object', err);
        }
        return;
      }

      // Prefix delete: paginated ListObjectsV2 → DeleteObjects in batches of 1000.
      const prefix = key.endsWith('/') ? key : `${key}/`;
      let ContinuationToken: string | undefined;
      try {
        do {
          const listed = await client.send(
            new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken }),
          );
          const objects = (listed.Contents ?? [])
            .map((o) => o.Key)
            .filter((k): k is string => Boolean(k));
          if (objects.length > 0) {
            // Quiet:false so the response always includes Errors[] when present;
            // a partial success would otherwise be invisible and the caller
            // would believe the prefix was fully wiped.
            const result = await client.send(
              new DeleteObjectsCommand({
                Bucket: bucket,
                Delete: { Objects: objects.map((Key) => ({ Key })), Quiet: false },
              }),
            );
            const errors = result.Errors ?? [];
            if (errors.length > 0) {
              const sample = errors
                .slice(0, 3)
                .map((e) => `${e.Key ?? '<unknown>'}: ${e.Code ?? ''} ${e.Message ?? ''}`.trim())
                .join('; ');
              throw new S3StorageError(
                `Bulk delete partially failed (${errors.length} of ${objects.length} objects): ${sample}${
                  errors.length > 3 ? ' …' : ''
                }`,
              );
            }
          }
          ContinuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
        } while (ContinuationToken);
      } catch (err) {
        throw wrapS3Error('delete-prefix', err);
      }
    });
  }

  async readFile(
    sessionId: string,
    path: string,
    maxSize?: number,
  ): Promise<{ content: string; encoding: 'utf-8' | 'base64' }> {
    return this.runOp(sessionId, 'readFile', async (client) => {
      const { bucket, key } = parseS3Path(path);
      if (!bucket || !key) throw new S3StorageError('Cannot read a non-key path');
      const limit = Math.min(maxSize || LIMITS.MAX_PREVIEW_BYTES, LIMITS.MAX_PREVIEW_BYTES);

      let head: HeadObjectCommandOutput;
      try {
        head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      } catch (err) {
        throw wrapS3Error('read-head', err);
      }
      if ((head.ContentLength ?? 0) > limit) {
        throw new S3StorageError(
          `File too large to preview: ${head.ContentLength} bytes (max ${limit}). Download it instead.`,
        );
      }
      // A Range request against a zero-length object is unsatisfiable — S3
      // answers 416 InvalidRange — so an empty file failed to preview at all.
      // There is nothing to fetch.
      if (head.ContentLength === 0) {
        return { content: '', encoding: 'utf-8' };
      }

      try {
        const out = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${limit - 1}` }),
        );
        const body = out.Body as Readable | undefined;
        if (!body) throw new S3StorageError('Empty response body');
        const chunks: Buffer[] = [];
        let received = 0;
        for await (const chunk of body as AsyncIterable<Buffer | Uint8Array>) {
          received += chunk.length;
          if (received > limit) {
            body.destroy();
            throw new S3StorageError(`Response exceeds the ${limit}-byte preview limit`);
          }
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const buffer = Buffer.concat(chunks);
        const ext = key.split('.').pop()?.toLowerCase() || '';
        const isBinary = BINARY_PREVIEW_EXTENSIONS.has(ext);

        return {
          content: buffer.toString(isBinary ? 'base64' : 'utf-8'),
          encoding: isBinary ? 'base64' : 'utf-8',
        };
      } catch (err) {
        throw wrapS3Error('read-object', err);
      }
    });
  }

  async writeFile(sessionId: string, path: string, content: string): Promise<void> {
    assertEditableText(content);
    return this.runOp(sessionId, 'writeFile', async (client) => {
      const { bucket, key } = parseS3Path(path);
      if (!bucket || !key) throw new S3StorageError('Cannot write to a non-key path');
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: content,
          }),
        );
      } catch (err) {
        throw wrapS3Error('write-object', err);
      }
    });
  }

  async streamDownload(
    sessionId: string,
    remotePath: string,
    localPath: string,
    onStep: StepCallback,
    signal: AbortSignal,
  ): Promise<void> {
    const client = this.requireClient(sessionId);
    const { bucket, key } = parseS3Path(remotePath);
    if (!bucket || !key) throw new S3StorageError('Cannot download a non-key path');

    if (signal.aborted) throw new AbortError('Transfer cancelled');

    let total = 0;
    let body: Readable;
    try {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: signal,
      });
      total = out.ContentLength ?? 0;
      body = out.Body as Readable;
      if (!body) throw new S3StorageError('Empty response body');
    } catch (err) {
      if (signal.aborted) throw new AbortError('Transfer cancelled');
      throw wrapS3Error('download-get', err);
    }

    return runPipeDownloadToFile({
      source: body,
      localPath,
      confined: true,
      signal,
      total,
      onStep,
      abortCleanupDelayMs: getTransferTunables().abortCleanupDelayMs,
      // Keeps a mid-stream S3 failure classified as an S3 error rather than
      // surfacing a bare SDK error the transfer queue can't categorise.
      mapSourceError: (err) => wrapS3Error('download-stream', err),
    });
  }

  async streamUpload(
    sessionId: string,
    localPath: string,
    remotePath: string,
    onStep: StepCallback,
    signal: AbortSignal,
  ): Promise<void> {
    const client = this.requireClient(sessionId);
    const { bucket, key } = parseS3Path(remotePath);
    if (!bucket || !key) throw new S3StorageError('Cannot upload to a non-key path');

    if (signal.aborted) throw new AbortError('Transfer cancelled');

    const { handle, stats } = await openUploadSource(localPath, signal);
    const total = stats.size;
    const body = handle.createReadStream({ autoClose: false });
    // The SDK may fail before it starts consuming the body.
    body.on('error', () => {});
    try {
      let partSize = getRuntimeNumber('S3_UPLOAD_PART_SIZE_BYTES');
      const maxS3Parts = 10000;
      if (total > 0 && total / partSize > maxS3Parts) {
        // S3 has a strict limit of 10,000 parts per multipart upload. If the file
        // size is larger than (10,000 * defaultPartSize), we must scale partSize
        // to avoid throwing a part count error.
        partSize = Math.ceil(total / maxS3Parts);
      }

      const upload = new Upload({
        client,
        params: { Bucket: bucket, Key: key, Body: body },
        // Tunable via settings (s3.uploadQueueSize / s3.uploadPartSizeBytes) —
        // see src/main/config/runtime.ts for the bounds.
        queueSize: getRuntimeNumber('S3_UPLOAD_QUEUE_SIZE'),
        partSize,
        // Tells the SDK to call AbortMultipartUpload + DeleteObject on any
        // failure path, so an erroring upload doesn't strand parts in the
        // bucket waiting to be billed.
        leavePartsOnError: false,
      });

      upload.on('httpUploadProgress', (p) => {
        const transferred = p.loaded ?? 0;
        onStep(transferred, 0, total || (p.total ?? 0));
      });

      // Track the in-flight abort so the outer flow can wait for the multipart
      // cleanup to land on the server before resolving. Without the await, the
      // process could exit (or the next op start) while AbortMultipartUpload is
      // still in flight, occasionally leaving orphaned parts behind despite
      // leavePartsOnError: false.
      let abortPromise: Promise<void> | null = null;
      const onAbort = (): void => {
        try {
          abortPromise = upload.abort().catch((err) => {
            log.warn(`[S3] AbortMultipartUpload failed for ${bucket}/${key}:`, err);
          });
        } catch (err) {
          log.warn(`[S3] upload.abort() threw synchronously for ${bucket}/${key}:`, err);
        }
        body.destroy();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      // The signal can have fired while opening the source, before this
      // listener existed to catch it — re-check now so a cancel during that
      // window isn't lost, letting an already-cancelled upload finish anyway.
      if (signal.aborted) {
        onAbort();
      }

      try {
        await upload.done();
      } catch (err) {
        // If the user aborted, surface a clean AbortError — but only after the
        // SDK's abort path has actually completed, otherwise the renderer can
        // start a new upload to the same key while the old multipart is still
        // being torn down (causes intermittent 409s on some S3 providers).
        if (signal.aborted) {
          if (abortPromise) {
            try {
              await abortPromise;
            } catch {
              // already logged inside onAbort
            }
          }
          throw new AbortError('Transfer cancelled');
        }
        throw wrapS3Error('upload', err);
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (abortPromise) await abortPromise;
      }
    } finally {
      body.destroy();
      await handle.close();
    }
  }

  listSessions(): {
    id: string;
    connectionId: string;
    connectionName: string;
    initialPath: string;
  }[] {
    return Array.from(this.sessions.entries()).map(([id, s]) => ({
      id,
      connectionId: s.connectionId,
      connectionName: s.connectionName,
      initialPath: s.defaultBucket ? `/${s.defaultBucket}` : '/',
    }));
  }
}

export const s3StorageProvider = new S3StorageProvider();
// Re-export type for IPC handlers
export type { CommonPrefix };
