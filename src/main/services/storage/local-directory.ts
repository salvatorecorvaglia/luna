import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ErrorCode, LunaError } from '@shared/errors';
import type { LocalFileEntry } from '@shared/types/sftp';
import { assertValidPath, isInsideDir } from '../../lib/validate';

export async function listLocalDirectory(
  dirPath: string,
  entryLimit?: number,
): Promise<LocalFileEntry[]> {
  assertValidPath(dirPath, 'dirPath');
  if (!isAbsolute(dirPath)) {
    throw new LunaError('dirPath must be absolute', ErrorCode.VALIDATION_ERROR);
  }
  const normalized = resolve(dirPath);
  // Defense-in-depth — restrict directory listing to the user's home subtree.
  // Use path.relative-based check so look-alike names like `/home/user-other`
  // can't slip past a naive `startsWith(home + '/')` prefix match.
  const home = homedir();
  // Check both the requested path and its real target. The string check
  // alone let a symlinked directory inside home (~/x -> /etc) list /etc.
  const denied = (): LunaError =>
    new LunaError(
      'Access denied: directory listing is restricted to the home directory',
      ErrorCode.FORBIDDEN,
    );
  if (!isInsideDir(normalized, home)) throw denied();
  const realDir = await realpath(normalized);
  if (!isInsideDir(realDir, await realpath(home).catch(() => home))) throw denied();
  const entries = await readdir(realDir, { withFileTypes: true });
  if (entryLimit !== undefined && entries.length > entryLimit) {
    throw new LunaError(
      `Folder comparison is limited to ${entryLimit} local entries. Choose a narrower folder.`,
      ErrorCode.VALIDATION_ERROR,
    );
  }
  const results: LocalFileEntry[] = [];

  // Batch limit to prevent OS file descriptor exhaustion. Iterate with an
  // index rather than materialising a `chunks` array first — that copied
  // every entry into a second structure before doing any work, which on a
  // large directory doubled peak memory for no benefit.
  const BATCH = 50;
  for (let start = 0; start < entries.length; start += BATCH) {
    const chunk = entries.slice(start, start + BATCH);
    const chunkResults = await Promise.all(
      chunk.map(async (entry) => {
        const fullPath = join(normalized, entry.name);
        try {
          // Use lstat for symlinks so we don't disclose metadata of files outside
          // the home jail via symlink targets. For symlinks we also stat()
          // to determine whether the target is a directory (used for navigation),
          // but only when the target resolves *within* the home subtree.
          const ls = await lstat(fullPath);
          let targetIsDirectory = ls.isDirectory();
          let size = ls.size;
          let mtimeMs = ls.mtimeMs;
          if (ls.isSymbolicLink()) {
            try {
              const target = await stat(fullPath);
              // realpath dereferences symlinks; resolve() only canonicalises the
              // path string, so a symlink targeting /etc would slip past the
              // home-jail check.
              const targetPath = await realpath(fullPath);
              const stillUnderHome = isInsideDir(targetPath, home);
              if (stillUnderHome) {
                targetIsDirectory = target.isDirectory();
                size = target.size;
                mtimeMs = target.mtimeMs;
              } else {
                targetIsDirectory = false;
              }
            } catch {
              // Broken symlink: keep lstat values, treat as non-directory.
              targetIsDirectory = false;
            }
          }
          return {
            name: entry.name,
            path: fullPath,
            size,
            modifiedAt: Math.floor(mtimeMs / 1000),
            isDirectory: targetIsDirectory,
            isSymlink: entry.isSymbolicLink(),
          };
        } catch (err) {
          if (entryLimit !== undefined) throw err;
          // Skip files we can't stat (permission errors, broken symlinks)
          return null;
        }
      }),
    );
    for (const res of chunkResults) {
      if (res) results.push(res);
    }
  }

  return results.sort((a, b) => {
    // Directories first, then alphabetical
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}
