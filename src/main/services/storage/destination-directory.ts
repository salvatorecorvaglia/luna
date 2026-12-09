import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isInsideDir } from '../../lib/validate';

/** Keep Linux writes relative to an open directory. Other platforms recheck the directory identity. */
export async function openDestinationDirectory(target: string, confined = false) {
  const directory = await realpath(dirname(target));
  if (confined && !isInsideDir(directory, await realpath(homedir()))) {
    throw new Error('Destination directory is outside the home directory');
  }
  const initial = await lstat(directory);
  const handle =
    process.platform === 'linux'
      ? await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      : undefined;

  const assertCurrent = async () => {
    const current = await lstat(directory);
    if (
      !current.isDirectory() ||
      current.dev !== initial.dev ||
      current.ino !== initial.ino ||
      (await realpath(directory)) !== directory
    ) {
      throw new Error('Destination directory changed');
    }
  };

  try {
    if (handle) {
      const current = await handle.stat();
      if (current.dev !== initial.dev || current.ino !== initial.ino) {
        throw new Error('Destination directory changed while opening');
      }
    }
    await assertCurrent();
    return {
      path: (leaf: string) => join(handle ? `/proc/self/fd/${handle.fd}` : directory, leaf),
      assertCurrent,
      close: async () => {
        await handle?.close();
      },
    };
  } catch (error) {
    await handle?.close();
    throw error;
  }
}
