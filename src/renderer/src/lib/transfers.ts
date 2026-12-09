import type { StorageBatchEntry } from '@shared/types/storage-provider';
import type { TransferType } from '@shared/types/transfer';
import { getApi } from '@/services/api';
import { useTransferStore } from '@/stores/transfer-store';

export interface EnqueueTransferParams {
  type: TransferType;
  sessionId: string;
  localPath: string;
  remotePath: string;
  fileName: string;
  /** Best-known size in bytes; progress events correct it once the transfer starts. */
  size: number;
}

/**
 * Start a transfer in main *and* register it in the renderer's queue.
 *
 * Both halves are required: progress/complete/error events for an id the
 * transfer store has never seen are dropped. Folder Sync called the IPC and
 * discarded the returned id, so its transfers ran invisibly — no progress, no
 * completion, no way to cancel. Going through one function keeps the two from
 * drifting apart again.
 */
const pendingRequests = new Map<string, Promise<string>>();

export async function enqueueTransfer(
  params: EnqueueTransferParams,
  submit = ({ type, ...request }: StorageBatchEntry) => getApi().storage[type](request),
): Promise<string> {
  const { type, sessionId, localPath, remotePath, fileName, size } = params;
  const existing = Array.from(useTransferStore.getState().transfers.values()).find(
    (item) =>
      item.type === type &&
      item.sessionId === sessionId &&
      item.localPath === localPath &&
      item.remotePath === remotePath &&
      (item.status === 'queued' || item.status === 'active'),
  );
  if (existing) return pendingRequests.get(existing.id) ?? existing.id;
  const transferId = crypto.randomUUID();
  useTransferStore.getState().addTransfer({
    id: transferId,
    type,
    localPath,
    remotePath,
    fileName,
    size,
    transferred: 0,
    status: 'queued',
    bytesPerSec: 0,
    sessionId,
  });
  const request = (async () => {
    try {
      const acceptedId = await submit({
        type,
        transferId,
        sessionId,
        localPath,
        remotePath,
      });
      if (acceptedId !== transferId)
        throw new Error('Transfer registration returned an unexpected id');
      return transferId;
    } catch (error) {
      if (useTransferStore.getState().transfers.get(transferId)?.status === 'queued') {
        useTransferStore.getState().removeTransfer(transferId);
      }
      throw error;
    }
  })();
  pendingRequests.set(transferId, request);
  try {
    return await request;
  } finally {
    pendingRequests.delete(transferId);
  }
}

export async function enqueueTransferBatch(items: EnqueueTransferParams[]) {
  const submitted: StorageBatchEntry[] = [];
  const replies: { resolve: (id: string) => void; reject: (error: unknown) => void }[] = [];
  const pending = Promise.allSettled(
    items.map((item) =>
      enqueueTransfer(
        item,
        (entry) =>
          new Promise((resolve, reject) => {
            submitted.push(entry);
            replies.push({ resolve, reject });
          }),
      ),
    ),
  );
  if (submitted.length > 0) {
    try {
      const results = await getApi().storage.enqueueBatch(submitted);
      if (results.length !== replies.length) throw new Error('Invalid transfer batch response');
      replies.forEach(({ resolve, reject }, index) => {
        const result = results[index]!;
        if ('id' in result) resolve(result.id);
        else reject(new Error(result.error));
      });
    } catch (error) {
      for (const reply of replies) reply.reject(error);
    }
  }
  return pending;
}
