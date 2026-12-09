import { AbortError } from './errors';

export class TimeoutError extends Error {
  constructor(
    public op: string,
    public timeoutMs: number,
  ) {
    super(`${op} timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

/** Race a promise against a timer. Rejects with TimeoutError if the timer wins. */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  op: string,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    onAbort = () => reject(new AbortError('Operation cancelled'));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => reject(new TimeoutError(op, timeoutMs)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }) as Promise<T>;
}
