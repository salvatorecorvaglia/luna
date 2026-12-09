import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { BINARY_PREVIEW_EXTENSIONS, IPC, LIMITS } from '@shared/constants';
import { ErrorCode, LunaError } from '@shared/errors';
import type { AuditExportOptions } from '@shared/types/session-audit';
import { dialog } from 'electron';
import { registerHandler } from '../lib/ipc-handler';
import {
  assertEditableText,
  assertNonEmptyString,
  assertSafeAbsolutePath,
  assertSafeRealAbsolutePath,
  assertValidPath,
  expandAndConfineToHome,
  expandAndValidatePrivateKeyPath,
} from '../lib/validate';
import { cliReferenceService } from '../services/cli-reference-service';
import { sessionAuditService } from '../services/session-audit-service';
import { atomicWriteText } from '../services/storage/atomic-write';
import { listLocalDirectory } from '../services/storage/local-directory';

export function registerShellHandlers(): void {
  registerHandler(IPC.SHELL_READDIR, async (_event, dirPath: string) => {
    return listLocalDirectory(dirPath);
  });

  registerHandler(IPC.SHELL_HOME_DIR, () => {
    return homedir();
  });

  registerHandler(
    IPC.SHELL_OPEN_FILE_DIALOG,
    async (_event, options?: { filters?: { name: string; extensions: string[] }[] }) => {
      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: options?.filters,
      });

      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }

      // Non-null: length check above guarantees index 0 exists.
      return realpath(result.filePaths[0]!);
    },
  );

  registerHandler(
    IPC.SHELL_SAVE_FILE_DIALOG,
    async (
      _event,
      options: {
        defaultPath?: string;
        filters?: { name: string; extensions: string[] }[];
        content: string;
      },
    ) => {
      const result = await dialog.showSaveDialog({
        defaultPath: options.defaultPath,
        filters: options.filters,
      });

      if (result.canceled || !result.filePath) return null;

      // Cap content size so a misbehaving renderer can't write arbitrarily large files.
      const MAX_BYTES = LIMITS.MAX_LOCAL_FILE_BYTES;
      if (typeof options.content !== 'string') {
        throw new LunaError('content must be a string', ErrorCode.VALIDATION_ERROR);
      }
      if (Buffer.byteLength(options.content, 'utf-8') > MAX_BYTES) {
        throw new LunaError(`content exceeds ${MAX_BYTES} bytes`, ErrorCode.VALIDATION_ERROR);
      }
      const safePath = resolve(result.filePath);
      await writeFile(safePath, options.content, 'utf-8');
      return safePath;
    },
  );

  registerHandler(IPC.SHELL_CHECK_FILE, async (_event, filePath: string) => {
    // Best-effort readability probe used by the connection form to validate a
    // private-key path before submission. Returns a structured result
    // rather than throwing so the renderer can surface a precise error.
    if (typeof filePath !== 'string' || filePath.length === 0) {
      return { ok: false, reason: 'empty' as const };
    }
    let expanded: string;
    try {
      expanded = await expandAndValidatePrivateKeyPath(filePath, 'filePath');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return { ok: false, reason: 'missing' as const };
      }
      return { ok: false, reason: 'forbidden' as const };
    }
    try {
      const ls = await lstat(expanded);
      if (!ls.isFile() && !ls.isSymbolicLink()) {
        return { ok: false, reason: 'not-a-file' as const };
      }
      if (ls.isSymbolicLink()) {
        await realpath(expanded);
      }
      await access(expanded, fsConstants.R_OK);
      return { ok: true as const };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { ok: false, reason: 'missing' as const };
      if (code === 'EACCES') return { ok: false, reason: 'permission' as const };
      return { ok: false, reason: 'unknown' as const };
    }
  });

  registerHandler(
    IPC.SHELL_JOIN_PATH,
    (_event, { base, fileName }: { base: string; fileName: string }) => {
      // base must be an absolute, canonical, home-confined path. Otherwise a
      // relative `../../etc` would join with basename(fileName) into a path
      // that escapes the user's home — `resolve()` alone wouldn't catch it
      // because resolve makes any relative input absolute against cwd.
      assertSafeAbsolutePath(base, 'base');
      assertValidPath(fileName, 'fileName');
      // Sanitize: use only the basename to prevent path traversal
      const safeName = basename(fileName);
      return resolve(join(base, safeName));
    },
  );
  registerHandler(IPC.SHELL_READ_FILE, async (_event, filePath: string) => {
    assertValidPath(filePath, 'filePath');
    // Resolve the *whole* path — every intermediate directory, not just the
    // final component — and confine the real target to home. Checking only
    // whether the last component was a link let ~/x/hosts with x -> /etc read
    // /etc/hosts, because O_NOFOLLOW below only guards the final component.
    const target = await expandAndConfineToHome(filePath, 'filePath', { requireExists: true });

    // Open with O_NOFOLLOW so the read is anchored to the inode we just
    // validated. If `target` is swapped to a symlink between realpath() and
    // open(), the open fails with ELOOP instead of silently following the
    // attacker's link out of the home jail.
    //
    // POSIX only: Node leaves O_NOFOLLOW undefined on Windows, where it ORs in
    // as 0. The realpath-based jail check above still applies there; only the
    // protection against a swap *between* check and open is missing (and
    // creating symlinks on Windows needs elevated rights or Developer Mode).
    const fh = await open(
      target,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    try {
      const s = await fh.stat();
      if (!s.isFile()) {
        throw new LunaError('Not a regular file', ErrorCode.VALIDATION_ERROR);
      }
      const MAX_BYTES = LIMITS.MAX_LOCAL_FILE_BYTES;
      if (s.size > MAX_BYTES) {
        throw new LunaError(
          `File is too large (${Math.round(s.size / 1024 / 1024)}MB). Max 50MB.`,
          ErrorCode.VALIDATION_ERROR,
        );
      }

      const data = await fh.readFile();
      const ext = filePath.split('.').pop()?.toLowerCase() || '';
      const isBinary = BINARY_PREVIEW_EXTENSIONS.has(ext);

      return {
        content: data.toString(isBinary ? 'base64' : 'utf-8'),
        encoding: isBinary ? 'base64' : 'utf-8',
        size: s.size,
      };
    } finally {
      await fh.close();
    }
  });

  registerHandler(
    IPC.SHELL_WRITE_FILE,
    async (_event, { filePath, content }: { filePath: string; content: string }) => {
      assertValidPath(filePath, 'filePath');
      assertEditableText(content);
      const expanded = await expandAndConfineToHome(filePath, 'filePath');
      const target = await assertSafeRealAbsolutePath(expanded, 'filePath');

      await atomicWriteText(target, content, true);
    },
  );

  const MAX_SEARCH_QUERY_LEN = 512;

  registerHandler(IPC.SHELL_CLI_REFERENCE, (_event, query: string) => {
    // Every sibling handler in this file validates; these two did not, so a
    // non-string reached .trim() and threw a TypeError that decayed into an
    // opaque INTERNAL_ERROR. An empty query is meaningful here (it lists all
    // docs), so only the type and length are constrained.
    if (query != null && typeof query !== 'string') {
      throw new LunaError('query must be a string', ErrorCode.VALIDATION_ERROR);
    }
    if (typeof query === 'string' && query.length > MAX_SEARCH_QUERY_LEN) {
      throw new LunaError(
        `query exceeds maximum length of ${MAX_SEARCH_QUERY_LEN} characters`,
        ErrorCode.VALIDATION_ERROR,
      );
    }
    return cliReferenceService.searchDocs(query);
  });

  registerHandler(IPC.SHELL_EXPORT_AUDIT_LOG, async (_event, options: AuditExportOptions) => {
    assertNonEmptyString(options?.sessionTitle, 'sessionTitle');
    const MAX_TITLE_LEN = 512;
    if (options.sessionTitle.length > MAX_TITLE_LEN) {
      throw new LunaError(
        `sessionTitle exceeds maximum length of ${MAX_TITLE_LEN} characters`,
        ErrorCode.VALIDATION_ERROR,
      );
    }
    if (typeof options.bufferText !== 'string') {
      throw new LunaError('bufferText must be a string', ErrorCode.VALIDATION_ERROR);
    }
    if (options.format !== 'json' && options.format !== 'html' && options.format !== 'txt') {
      throw new LunaError('format must be one of json, html, txt', ErrorCode.VALIDATION_ERROR);
    }
    const content = sessionAuditService.formatAuditLog(options);
    const { sessionTitle, format } = options;
    const name = sessionTitle
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '-')
      .slice(0, 100);
    const result = await dialog.showSaveDialog({
      defaultPath: `audit-${name}-${Date.now()}.${format}`,
      filters: [{ name: `${format.toUpperCase()} Log File`, extensions: [format] }],
    });
    if (result.canceled || !result.filePath) return null;

    await atomicWriteText(result.filePath, content);
    return { success: true, path: result.filePath };
  });
}
