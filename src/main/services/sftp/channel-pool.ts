import { LIMITS } from '@shared/constants';
import type { SFTPWrapper } from 'ssh2';
import { getSftpIdleTunables } from '../../config/runtime';
import { SshConnectionError } from '../../lib/errors';
import log from '../../lib/logger';
import { releaseStorageBucket } from '../../lib/rate-limiter';
import { TimeoutError, withTimeout } from '../../lib/with-timeout';
import { sshManager } from '../ssh-manager';
import { isSessionFatal } from './sftp-helpers';

export class SftpChannelPool {
  private sftpSessions = new Map<string, SFTPWrapper>();
  /**
   * In-flight SFTP-subsystem open promises, keyed by sessionId. Concurrent
   * callers of getSftp() for the same session share one open instead of each
   * opening a fresh subsystem and discarding all but the last — which leaks
   * the SFTPWrapper instances we drop on the floor when `sftpSessions.set`
   * overwrites them.
   */
  private opening = new Map<string, Promise<SFTPWrapper>>();
  private lastAccess = new Map<string, number>();
  /**
   * Bumped whenever a session is torn down. An in-flight `client.sftp()`
   * captures the value and refuses to install its wrapper if it has moved on —
   * see getSftp().
   */
  private openGen = new Map<string, number>();
  private nextGeneration = 0;
  /** Number of in-flight ops per session — idle sweep skips sessions with leases > 0. */
  private leases = new Map<string, number>();
  /**
   * Sessions in the middle of being torn down. New lease acquisitions throw
   * so a concurrent op can't grab a session that's about to close.
   */
  private closing = new Set<string>();
  /** Timer handle so the interval can be cleared on dispose. */
  private idleCheckTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    sshManager.onSessionDisconnect((sessionId) => {
      this.openGen.delete(sessionId);
      this.sftpSessions.delete(sessionId);
      this.opening.delete(sessionId);
      this.lastAccess.delete(sessionId);
      this.leases.delete(sessionId);
      this.closing.delete(sessionId);
      // Free the rate-limiter bucket so disconnected sessions don't accumulate.
      releaseStorageBucket(sessionId);
    });
  }

  /**
   * Start the idle-sweep timer. Call from `whenReady`, paired with dispose() on
   * `before-quit` — this manager's lifecycle is owned by index.ts at both ends.
   *
   * This used to live in the constructor, which runs at import time because the
   * module exports a singleton instance. That made the interval's period a
   * setting read during module evaluation, which opened the database before the
   * single-instance lock was taken. Idempotent, so a double call is harmless.
   */
  start(): void {
    if (this.idleCheckTimer) return;
    const { checkIntervalMs } = getSftpIdleTunables();
    this.idleCheckTimer = setInterval(() => this.cleanupIdle(), checkIntervalMs);
    // Unref so an unexpected uncaughtException-then-quit path can't be
    // held open by this timer alone if `before-quit` doesn't fire (e.g. a
    // crash during init). Production cleanup still goes through dispose().
    // setInterval in Node returns a Timeout whose .unref() is always defined.
    this.idleCheckTimer.unref();
  }

  /** Stop the idle-sweep timer. Call from `before-quit`. */
  dispose(): void {
    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
  }

  private cleanupIdle(): void {
    const now = Date.now();
    const { idleTimeoutMs } = getSftpIdleTunables();
    // Snapshot the entries first: closeSftp() mutates lastAccess, which
    // would otherwise risk skipping or revisiting entries during iteration.
    for (const [sessionId, lastTime] of Array.from(this.lastAccess)) {
      if (
        now - lastTime > idleTimeoutMs &&
        (this.leases.get(sessionId) ?? 0) === 0 &&
        !this.closing.has(sessionId)
      ) {
        // Mark closing *before* the synchronous close so a concurrent acquireLease
        // (which checks the flag) can't sneak in between the check and the close.
        this.closing.add(sessionId);
        // Recheck after marking: if the lease counter ticked up between the
        // earlier read and this point (single-threaded JS makes this only
        // possible if a microtask executed mid-loop, but defending against
        // future restructuring is cheap), bail out and leave the session.
        if ((this.leases.get(sessionId) ?? 0) > 0) {
          this.closing.delete(sessionId);
          continue;
        }
        log.info(`[SFTP] Closing idle session: ${sessionId}`);
        try {
          this.closeSftp(sessionId);
        } finally {
          this.closing.delete(sessionId);
        }
      }
    }
  }

  /** Invalidate any in-flight channel open for this session. */
  private bumpOpenGen(sessionId: string): void {
    this.openGen.set(sessionId, ++this.nextGeneration);
  }

  private channelGeneration(sessionId: string): number {
    if (!this.openGen.has(sessionId)) this.bumpOpenGen(sessionId);
    return this.openGen.get(sessionId)!;
  }

  /**
   * Take a lease for an in-flight op. Returns the channel generation it was
   * taken under; pass it back to releaseLease().
   *
   * The generation is what keeps the count honest across a close: closeSftp()
   * and a disconnect wipe `leases`, and the ops that were in flight then still
   * release when they unwind. Without the check those late releases
   * decremented leases taken on the *new* channel, driving its count to zero
   * while ops were running — and the idle sweep closes a zero-lease session.
   */
  protected acquireLease(sessionId: string): number {
    if (this.closing.has(sessionId)) {
      throw new SshConnectionError('SFTP session is closing');
    }
    this.leases.set(sessionId, (this.leases.get(sessionId) ?? 0) + 1);
    this.lastAccess.set(sessionId, Date.now());
    return this.channelGeneration(sessionId);
  }

  protected releaseLease(sessionId: string, gen: number): void {
    if ((this.openGen.get(sessionId) ?? 0) !== gen) return;
    const next = (this.leases.get(sessionId) ?? 0) - 1;
    if (next <= 0) this.leases.delete(sessionId);
    else this.leases.set(sessionId, next);
    this.lastAccess.set(sessionId, Date.now());
  }

  async getSftp(sessionId: string): Promise<SFTPWrapper> {
    this.lastAccess.set(sessionId, Date.now());
    const existing = this.sftpSessions.get(sessionId);
    if (existing) return existing;

    // Coalesce concurrent opens. Without this, two callers entering getSftp()
    // before either has installed the wrapper would both call client.sftp(),
    // each get a fresh SFTPWrapper, and the second sftpSessions.set() would
    // strand the first (no end() call, no close listener attached → leak).
    const inFlight = this.opening.get(sessionId);
    if (inFlight) return inFlight;

    const session = sshManager.getSession(sessionId);
    if (!session) {
      throw new SshConnectionError('SSH session not found');
    }

    // Wrap the sftp() callback in a timeout. ssh2's client.sftp() has no
    // intrinsic deadline — if the server is unresponsive or the underlying
    // TCP socket hangs mid-SSH-channel-open, the callback never fires and
    // every subsequent SFTP op (list, stat, transfer) is queued behind a
    // promise that will never settle. The cap mirrors STORAGE_OP_TIMEOUT_MS
    // so the worst case for any SFTP op is one timeout window.
    //
    // withTimeout does not cancel the loser, and ssh2 will still invoke the
    // callback afterwards. Two ways that used to leak a live SSH channel:
    // the open timed out, or the session was disconnected while the channel
    // was being established — either way the late callback ran
    // `sftpSessions.set(...)` and installed a wrapper for a session that was
    // already gone, with nothing left to ever call end() on it.
    const gen = this.channelGeneration(sessionId);
    let abandoned = false;

    const open = withTimeout(
      new Promise<SFTPWrapper>((resolve, reject) => {
        session.client.sftp((err, sftp) => {
          if (err) return reject(err);

          if (abandoned || (this.openGen.get(sessionId) ?? 0) !== gen) {
            // Close the channel we just opened rather than stranding it.
            try {
              sftp.end();
            } catch {
              // already torn down
            }
            reject(new SshConnectionError('SFTP session closed while its channel was opening'));
            return;
          }

          this.sftpSessions.set(sessionId, sftp);

          sftp.on('close', () => {
            // Identity-checked: a late close from a replaced channel must not
            // remove the wrapper that superseded it.
            if (this.sftpSessions.get(sessionId) === sftp) this.sftpSessions.delete(sessionId);
          });

          sftp.on('error', (err: unknown) => {
            log.error(`[SFTP] Stream error for session ${sessionId}:`, err);
          });

          resolve(sftp);
        });
      }),
      LIMITS.STORAGE_OP_TIMEOUT_MS,
      `sftp:open(${sessionId})`,
    )
      .catch((err: unknown) => {
        // Covers the timeout: mark the open abandoned so a callback arriving
        // later ends its channel instead of installing it.
        abandoned = true;
        throw err;
      })
      .finally(() => {
        // Clear the reservation once the open settles so a later disconnect →
        // reconnect cycle can open a fresh subsystem. Equality check protects
        // against an unrelated entry installed by a race.
        if (this.opening.get(sessionId) === open) this.opening.delete(sessionId);
      });
    this.opening.set(sessionId, open);
    return open;
  }

  /** Run an SFTP operation with timeout + auto-invalidate the session on fatal errors. */
  protected async runOp<T>(
    sessionId: string,
    op: string,
    fn: (sftp: SFTPWrapper) => Promise<T>,
    timeoutMs: number = LIMITS.STORAGE_OP_TIMEOUT_MS,
  ): Promise<T> {
    const gen = this.acquireLease(sessionId);
    try {
      const sftp = await this.getSftp(sessionId);
      return await withTimeout(fn(sftp), timeoutMs, `sftp:${op}`);
    } catch (err) {
      if ((this.openGen.get(sessionId) ?? 0) === gen && this.shouldInvalidate(sessionId, err)) {
        log.warn(`[SFTP] Invalidating session ${sessionId} after ${op} failure: ${String(err)}`);
        // Bumps the generation, so the release below is a no-op.
        this.closeSftp(sessionId);
      }
      throw err;
    } finally {
      this.releaseLease(sessionId, gen);
    }
  }

  /**
   * Whether an op failure means the channel itself is unusable.
   *
   * A timeout is ambiguous: it can be a hung channel, or just one slow op (a
   * huge directory listing). Treating every timeout as fatal tore the channel
   * down under every other op sharing it, killing unrelated transfers. So a
   * timeout only invalidates when this op was the only one in flight — if
   * others are still running, the channel is evidently alive enough to carry
   * them, and a genuinely dead one will fail them with a channel error soon
   * enough.
   */
  private shouldInvalidate(sessionId: string, err: unknown): boolean {
    if (err instanceof TimeoutError) return (this.leases.get(sessionId) ?? 0) <= 1;
    return isSessionFatal(err);
  }

  closeSftp(sessionId: string): void {
    // Invalidate any channel still being opened, so it ends itself rather than
    // installing over the close we are performing here.
    this.openGen.delete(sessionId);
    const sftp = this.sftpSessions.get(sessionId);
    if (sftp) {
      try {
        sftp.end();
      } catch {
        // ignore close errors on an already-broken handle
      }
      this.sftpSessions.delete(sessionId);
    }
    // The reservation was left behind, so a close racing an open stranded an
    // entry in `opening` that every later getSftp() would await forever.
    this.opening.delete(sessionId);
    this.lastAccess.delete(sessionId);
    this.leases.delete(sessionId);
  }
}
