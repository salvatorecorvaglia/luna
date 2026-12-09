import { randomUUID } from 'node:crypto';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { basename } from 'node:path';
import { openDestinationDirectory } from './destination-directory';

/** Publish a complete sibling file; a failed write never truncates the original. */
export async function atomicWriteText(
  target: string,
  content: string,
  confined = false,
): Promise<void> {
  const directory = await openDestinationDirectory(target, confined);
  try {
    const destination = directory.path(basename(target));
    const readDestination = () =>
      lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    const previous = await readDestination();
    if (previous && !previous.isFile()) throw new Error('Destination must be a regular file');
    const temp = directory.path(`.luna-save-${randomUUID()}`);
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      if (previous) await handle.chmod(previous.mode & 0o777);
      await handle.sync();
      await handle.close();
      await directory.assertCurrent();
      const current = await readDestination();
      if (
        current?.dev !== previous?.dev ||
        current?.ino !== previous?.ino ||
        current?.mtimeMs !== previous?.mtimeMs ||
        current?.size !== previous?.size
      ) {
        throw new Error('Destination file changed while saving');
      }
      await rename(temp, destination);
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
      throw error;
    }
  } finally {
    await directory.close();
  }
}
