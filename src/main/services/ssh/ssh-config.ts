import { getCiphers } from 'node:crypto';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { IPC } from '@shared/constants';
import type { AuthType } from '@shared/types/connection';
import { type CipherAlgorithm, type ConnectConfig, utils } from 'ssh2';
import log from '../../lib/logger';
import { expandAndValidatePrivateKeyPath } from '../../lib/validate';
import { retrieveCredential } from '../credential-store';
import { getSetting } from '../database';
import { emitToRenderer } from '../emit';
import { fingerprintKey, getStoredHostKey, verifyHostKey } from '../host-key-store';
import { type PendingHostKeyRegistry, parseHostKeyAlgorithm } from './host-key-flow';

/**
 * Defense-in-depth cap on credential length. The IPC layer rejects secrets
 * longer than MAX_SECRET_LEN before they ever reach this module, but a
 * compromised credential store entry, a migration bug, or a future direct
 * caller could still hand us an oversized blob — fed to ssh2's key parser
 * or sent on the wire to a peer, that's a cheap DoS surface. 4 KiB
 * comfortably exceeds any legitimate passphrase or password.
 */
const MAX_SECRET_BYTES = 4096;

function assertSecretLength(value: string | null | undefined, label: string): void {
  if (
    value !== undefined &&
    value !== null &&
    Buffer.byteLength(value, 'utf-8') > MAX_SECRET_BYTES
  ) {
    throw new Error(`${label} exceeds ${MAX_SECRET_BYTES}-byte limit`);
  }
}

/**
 * Filter a list of SSH algorithms against what the current Node.js crypto
 * implementation actually supports. Prevents "Unsupported algorithm" errors
 * when a modern primitive (like chacha20-poly1305) is missing from the
 * underlying OpenSSL build.
 */
function filterSupportedCiphers(requested: CipherAlgorithm[]): CipherAlgorithm[] {
  const supported = new Set(getCiphers());
  return requested.filter((c) => {
    // Map SSH cipher names to OpenSSL names used by Node's crypto.getCiphers()
    if (c === 'chacha20-poly1305@openssh.com') return supported.has('chacha20-poly1305');
    if (c === 'aes128-gcm@openssh.com') return supported.has('aes-128-gcm');
    if (c === 'aes256-gcm@openssh.com') return supported.has('aes-256-gcm');
    if (c === 'aes128-ctr') return supported.has('aes-128-ctr');
    if (c === 'aes192-ctr') return supported.has('aes-192-ctr');
    if (c === 'aes256-ctr') return supported.has('aes-256-ctr');
    return true;
  });
}

export interface ConnectParams {
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  privateKeyPath?: string | null;
  password?: string;
  passphrase?: string;
  keepaliveInterval?: number;
  keepaliveCountMax?: number;
}

export interface BuildConfigOptions {
  /** Registry that captures candidate keys awaiting user trust. */
  pendingHostKeys: PendingHostKeyRegistry;
  /** Stable id for the connection row, used for emit metadata + credential lookup. */
  connectionId?: string;
  /** Stable id for the open session, used for emit metadata. */
  sessionId?: string;
}

/**
 * Build an ssh2 `ConnectConfig` from raw user input + the host-key trust
 * machinery. Pulled out of `SshManager` so `connect()` and `testConnection()`
 * share the same auth + verifier logic without sharing private state.
 *
 * Returns `{config}` on success, or `{config, error}` if private-key read
 * failed — the partial `config` is returned so callers can still introspect
 * what was attempted.
 */
/**
 * Tiny LRU for parsed private-key buffers, keyed by `path|mtimeMs|size`.
 * Re-reading and parsing a key on every connect was noticeable on rapid
 * reconnect storms; mtime+size form a cheap freshness signal so an edited
 * key file invalidates automatically.
 */
const KEY_CACHE_MAX = 8;
const MAX_PRIVATE_KEY_BYTES = 1024 * 1024;
const keyCache = new Map<string, Buffer>();
/**
 * In-flight read dedup. Two concurrent connects against the same key file
 * (common on rapid reconnect bursts and parallel SFTP/SSH sessions) would
 * otherwise both miss the cache, both stat+read the file, and both write
 * the result back — wasting disk I/O and widening the window during which
 * private key material lives on the heap unnecessarily. The map holds the
 * pending promise so concurrent callers join the same read.
 */
const keyReadInFlight = new Map<string, Promise<Buffer>>();

/**
 * Returns a private *copy* of the cached key bytes. The cache scrubs buffers
 * it evicts, and it used to hand out the cached buffer itself — so a
 * concurrent read that evicted it between this promise resolving and the
 * caller's parseKey() zeroed the key mid-use and the connect failed with a
 * bogus "invalid key". The caller owns (and scrubs) its copy.
 */
async function loadPrivateKeyCached(absPath: string): Promise<Buffer> {
  return Buffer.from(await loadPrivateKeyShared(absPath));
}

async function loadPrivateKeyShared(absPath: string): Promise<Buffer> {
  const st = await stat(absPath);
  if (!st.isFile() || st.size > MAX_PRIVATE_KEY_BYTES) {
    throw new Error('Private key must be a regular file no larger than 1 MiB');
  }
  const key = `${absPath}|${st.mtimeMs}|${st.size}`;
  const hit = keyCache.get(key);
  if (hit) {
    // Refresh recency: Map iteration order is insertion order, so re-set
    // moves the entry to the MRU end of the eviction queue.
    keyCache.delete(key);
    keyCache.set(key, hit);
    return hit;
  }

  // If a read for the same composite key is already in flight, await its
  // result instead of issuing a duplicate.
  const pending = keyReadInFlight.get(key);
  if (pending) return pending;

  const readPromise = (async (): Promise<Buffer> => {
    const handle = await open(
      absPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let buf: Buffer;
    try {
      const current = await handle.stat();
      if (
        !current.isFile() ||
        current.dev !== st.dev ||
        current.ino !== st.ino ||
        current.size !== st.size
      ) {
        throw new Error('Private key changed while opening');
      }
      const bytes = Buffer.alloc(st.size + 1);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead !== st.size) {
        bytes.fill(0);
        throw new Error('Private key changed while reading');
      }
      buf = bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    keyCache.set(key, buf);
    while (keyCache.size > KEY_CACHE_MAX) {
      const oldest = keyCache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = keyCache.get(oldest);
      keyCache.delete(oldest);
      // Best-effort scrub: zero the buffer contents so private key material
      // doesn't linger in the V8 heap longer than necessary.
      if (evicted) evicted.fill(0);
    }
    return buf;
  })().finally(() => {
    // Equality check guards against a stale entry left behind by an
    // overlapping eviction-then-reinsertion sequence.
    if (keyReadInFlight.get(key) === readPromise) keyReadInFlight.delete(key);
  });
  keyReadInFlight.set(key, readPromise);
  return readPromise;
}

export async function buildConnectConfig(
  params: ConnectParams,
  opts: BuildConfigOptions,
): Promise<{ config: ConnectConfig; error?: string }> {
  const { pendingHostKeys, connectionId, sessionId } = opts;

  const config: ConnectConfig = {
    host: params.host,
    port: params.port,
    username: params.username,
    // 0 means "not set", not "disabled": it is the column default from
    // migration 016, and the connection form can't produce it (it coerces a
    // blank or 0 field to 10 s). Passing it through turned ssh2 keepalive off
    // for every saved connection and ignored the global setting, so idle
    // sessions behind NAT dropped silently.
    keepaliveInterval:
      params.keepaliveInterval && params.keepaliveInterval > 0
        ? params.keepaliveInterval
        : getSetting('ssh.keepAliveInterval', 10000),
    keepaliveCountMax:
      params.keepaliveCountMax && params.keepaliveCountMax > 0 ? params.keepaliveCountMax : 3,
    readyTimeout: getSetting('ssh.readyTimeout', 30000),
    // Restrict negotiation to modern primitives. ssh2's defaults still include
    // some legacy options (e.g. sha1 HMACs, diffie-hellman-group14-sha1).
    // Reject those at the protocol layer so a misconfigured server can't
    // downgrade us. Order is the offered preference.
    algorithms: {
      kex: [
        'curve25519-sha256',
        'curve25519-sha256@libssh.org',
        'ecdh-sha2-nistp256',
        'ecdh-sha2-nistp384',
        'ecdh-sha2-nistp521',
        'diffie-hellman-group-exchange-sha256',
        'diffie-hellman-group16-sha512',
        'diffie-hellman-group18-sha512',
      ],
      cipher: filterSupportedCiphers([
        'chacha20-poly1305@openssh.com',
        'aes128-gcm@openssh.com',
        'aes256-gcm@openssh.com',
        'aes128-ctr',
        'aes192-ctr',
        'aes256-ctr',
      ]),
      serverHostKey: [
        'ssh-ed25519',
        'ecdsa-sha2-nistp256',
        'ecdsa-sha2-nistp384',
        'ecdsa-sha2-nistp521',
        'rsa-sha2-512',
        'rsa-sha2-256',
      ],
      hmac: [
        'hmac-sha2-256-etm@openssh.com',
        'hmac-sha2-512-etm@openssh.com',
        'hmac-sha2-256',
        'hmac-sha2-512',
      ],
      compress: ['none', 'zlib@openssh.com'],
    },
    hostVerifier: (key: Buffer) => {
      const algorithm = parseHostKeyAlgorithm(key);
      const result = verifyHostKey(params.host, params.port, key, algorithm);
      if (result.weakAlgorithm) {
        // Don't prompt the user — refusing weak algorithms is a hard policy.
        // Log to the audit trail so a series of weak-algo rejections is
        // diagnosable (server misconfig vs MITM downgrade attempt).
        log.warn(
          `[host-key] refused weak algorithm "${algorithm}" for ${params.host}:${params.port} (fingerprint ${fingerprintKey(key)})`,
        );
        emitToRenderer(IPC.SSH_ON_ERROR, {
          sessionId: sessionId ?? '',
          error: `Refusing weak host-key algorithm "${algorithm}". The server should be reconfigured to advertise ed25519, ecdsa, or rsa-sha2-* host keys.`,
        });
        return false;
      }
      if (!result.trusted) {
        const stored = getStoredHostKey(params.host, params.port);
        // Audit trail: log every rejection with the fingerprint + algorithm.
        // Keep the two cases at different levels: an unknown host is routine
        // (once per host, TOFU deliberately prompts instead of auto-storing),
        // while a *changed* key is what an MITM looks like in practice and is
        // the signal worth spotting when scanning logs. Logging both as a
        // warning buried the one that matters.
        if (result.isFirst) {
          log.info(
            `[host-key] unknown host ${params.host}:${params.port} — prompting for trust ` +
              `(algorithm=${algorithm}, fingerprint=${fingerprintKey(key)})`,
          );
        } else {
          log.warn(
            `[host-key] KEY CHANGED for ${params.host}:${params.port} ` +
              `(algorithm=${algorithm}, fingerprint=${fingerprintKey(key)}, ` +
              `stored=${stored?.fingerprint ?? 'none'})`,
          );
        }
        pendingHostKeys.remember(params.host, params.port, key, algorithm);
        emitToRenderer(IPC.SSH_ON_HOST_KEY_CHANGE, {
          sessionId: sessionId ?? '',
          connectionId: connectionId ?? '',
          host: params.host,
          port: params.port,
          storedFingerprint: stored?.fingerprint ?? '',
          newFingerprint: fingerprintKey(key),
          algorithm,
          isFirst: result.isFirst,
        });
        // Only a changed key is reported as a session error. On first use the
        // host-key dialog is the whole story, and painting a red
        // "--- Error: Unknown host ... ---" into the terminal underneath it
        // makes a routine prompt read as a connection failure.
        if (!result.isFirst) {
          emitToRenderer(IPC.SSH_ON_ERROR, {
            sessionId: sessionId ?? '',
            error: `Host key for ${params.host}:${params.port} has changed. Confirm the new fingerprint before reconnecting.`,
          });
        }
      }
      return result.trusted;
    },
  };

  // If a transient password/passphrase was supplied (test-connection on
  // unsaved settings), use it directly. Otherwise look up the saved
  // credential by connectionId, but only for the active authType.
  const password =
    params.authType === 'password'
      ? (params.password ?? (connectionId ? retrieveCredential(connectionId) : undefined))
      : undefined;
  const passphrase =
    params.authType === 'key+passphrase'
      ? (params.passphrase ?? (connectionId ? retrieveCredential(connectionId) : undefined))
      : undefined;

  // Defense-in-depth length check: the IPC layer caps incoming secrets, but
  // saved credentials, future call sites, or a corrupted store could still
  // surface oversized values.
  try {
    assertSecretLength(password, 'SSH password');
    assertSecretLength(passphrase, 'SSH key passphrase');
  } catch (err) {
    return { config, error: err instanceof Error ? err.message : String(err) };
  }

  if (params.authType === 'password') {
    config.password = password || undefined;
    return { config };
  }

  if (params.authType === 'key' || params.authType === 'key+passphrase') {
    if (!params.privateKeyPath) {
      return { config, error: 'Private key path not configured' };
    }
    try {
      // Expand ~ via os.homedir() (not $HOME, which can be unset/empty and
      // collapse "~/.." into "/.."), then confine the real (symlink-resolved)
      // target to the home subtree or one of the standard SSH key directories.
      //
      // This comment used to claim home-directory confinement while
      // expandAndValidatePrivateKeyPath explicitly documented the opposite and
      // accepted any absolute path. The confinement is now real.
      const keyPath = await expandAndValidatePrivateKeyPath(
        params.privateKeyPath,
        'privateKeyPath',
      );
      const keyBuf = await loadPrivateKeyCached(keyPath);
      let parsedKey: ReturnType<typeof utils.parseKey>;
      let isPuttyKey = false;
      try {
        parsedKey = utils.parseKey(keyBuf, passphrase || undefined);
        isPuttyKey = keyBuf.toString('utf-8').includes('PuTTY-User-Key-File');
      } finally {
        keyBuf.fill(0);
      }

      if (parsedKey instanceof Error) {
        log.warn(`[SSH] Failed to parse private key: ${parsedKey.message}`);
        // If it's a PuTTY key and we got an unsupported format error, it might
        // be an encrypted key where the user didn't provide a passphrase, or
        // a version we truly don't support.
        if (parsedKey.message.includes('Unsupported key format') && isPuttyKey) {
          return {
            config,
            error:
              'Unsupported or encrypted PuTTY key. If the key is encrypted, please use "Key + Passphrase" mode.',
          };
        }
        return { config, error: `Invalid private key: ${parsedKey.message}` };
      }

      config.privateKey = parsedKey.getPrivatePEM();
    } catch (err: unknown) {
      // Log underlying details, but surface only a generic message — fs
      // error strings include the absolute key path which we never want
      // to leak across IPC.
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      log.warn(`[SSH] Failed to read private key (${code ?? 'unknown'})`);
      const message = err instanceof Error ? err.message : '';
      const reason =
        code === 'ENOENT'
          ? 'Private key file not found'
          : code === 'EACCES'
            ? 'Permission denied reading private key'
            : message.includes('home directory')
              ? 'Private key path must be inside the home directory'
              : 'Failed to read private key';
      return { config, error: reason };
    }
  }

  return { config };
}
