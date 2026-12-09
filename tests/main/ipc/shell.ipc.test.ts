import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPC } from '@shared/constants';
import { dialog } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const isWindows = platform() === 'win32';

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
}));

import { registerShellHandlers } from '../../../src/main/ipc/shell.ipc';

beforeEach(() => {
  handlers.clear();
  registerShellHandlers();
});

describe('shell IPC — homeDir', () => {
  it('returns os.homedir()', async () => {
    const result = await handlers.get(IPC.SHELL_HOME_DIR)!({});
    expect(result).toBe(homedir());
  });
});

describe('shell IPC — joinPath', () => {
  it('strips path separators from fileName before joining', async () => {
    const home = homedir();
    const result = await handlers.get(IPC.SHELL_JOIN_PATH)!(
      {},
      { base: home, fileName: 'sub/evil.txt' },
    );
    // basename() should reduce 'sub/evil.txt' → 'evil.txt'
    expect(result).toBe(join(home, 'evil.txt'));
  });

  it('refuses traversal segments embedded in fileName', async () => {
    const home = homedir();
    // basename('../../etc/passwd') is 'passwd' — the resolved path is base/passwd,
    // never escapes. This documents the contract.
    const result = await handlers.get(IPC.SHELL_JOIN_PATH)!(
      {},
      { base: home, fileName: '../../etc/passwd' },
    );
    expect(result).toBe(join(home, 'passwd'));
  });

  it('rejects an empty base path via assertValidPath', async () => {
    await expect(
      handlers.get(IPC.SHELL_JOIN_PATH)!({}, { base: '', fileName: 'x' }),
    ).rejects.toThrow(/non-empty string/);
  });
});

describe('shell IPC — readFile jail', () => {
  it('refuses paths outside the home directory', async () => {
    await expect(handlers.get(IPC.SHELL_READ_FILE)!({}, '/etc/passwd')).rejects.toThrow(
      /home directory/,
    );
  });
});

describe('shell IPC — checkFile', () => {
  it('returns {ok:false, reason:"empty"} for empty input', async () => {
    const result = await handlers.get(IPC.SHELL_CHECK_FILE)!({}, '');
    expect(result).toEqual({ ok: false, reason: 'empty' });
  });

  it('returns {ok:false, reason:"missing"} for a path that does not exist', async () => {
    const result = await handlers.get(IPC.SHELL_CHECK_FILE)!(
      {},
      `${homedir()}/.luna-test-nonexistent-${Date.now()}`,
    );
    expect(result).toEqual({ ok: false, reason: 'missing' });
  });

  /**
   * These two used to assert the opposite — that checkFile happily probed
   * /etc/hosts — and did so with an `if (result.ok) ... else ...` shape that
   * accepted either outcome, so neither branch really pinned anything.
   *
   * checkFile reports missing / permission / not-a-file / ok for whatever path
   * it is handed, and it was not home-confined, which made it an
   * existence-and-readability oracle over the whole filesystem for a
   * compromised renderer. It is now confined to the home subtree plus the
   * standard SSH key directories.
   */
  it('refuses ~/../ traversal out of the home subtree', async () => {
    const result = await handlers.get(IPC.SHELL_CHECK_FILE)!({}, '~/../../../etc/hosts');
    expect(result).toEqual({ ok: false, reason: 'forbidden' });
  });

  it('refuses an absolute path outside home and the SSH key directories', async () => {
    const result = await handlers.get(IPC.SHELL_CHECK_FILE)!({}, '/etc/hosts');
    expect(result).toEqual({ ok: false, reason: 'forbidden' });
  });
});

describe('shell IPC — symlink jail (TOCTOU & bypass)', () => {
  let workdir: string;

  beforeEach(async () => {
    // Create a working directory inside HOME so jail checks pass for the link,
    // but with a target outside HOME so we can verify the dereferenced target is rejected.
    workdir = await mkdtemp(join(homedir(), '.luna-test-symlink-'));
  });

  afterEach(async () => {
    await rm(workdir, { recursive: true, force: true });
  });

  it.skipIf(isWindows)('readFile rejects a symlink inside home pointing outside', async () => {
    const link = join(workdir, 'escape');
    // /etc exists on darwin/linux; use a system path outside the home jail.
    await symlink('/etc/hosts', link);
    await expect(handlers.get(IPC.SHELL_READ_FILE)!({}, link)).rejects.toThrow(
      /outside the home directory/,
    );
  });

  it.skipIf(isWindows)(
    'readFile rejects a path that escapes through a symlinked directory',
    async () => {
      // Regression: only the *final* component was checked for being a link
      // (and O_NOFOLLOW only covers the final component), so ~/x/etc-dir/hosts
      // with etc-dir -> /etc read /etc/hosts.
      const dirLink = join(workdir, 'etc-dir');
      await symlink('/etc', dirLink);
      await expect(handlers.get(IPC.SHELL_READ_FILE)!({}, join(dirLink, 'hosts'))).rejects.toThrow(
        /outside the home directory/,
      );
    },
  );

  it.skipIf(isWindows)(
    'readdir refuses to list a directory reached through a symlink out of home',
    async () => {
      // Regression: readdir never resolved the path it listed, so a link to /etc
      // listed /etc.
      const dirLink = join(workdir, 'etc-dir');
      await symlink('/etc', dirLink);
      await expect(handlers.get(IPC.SHELL_READDIR)!({}, dirLink)).rejects.toThrow(
        /restricted to the home directory/,
      );
    },
  );

  it('readdir does not classify an out-of-home symlink target as a directory', async () => {
    const subdir = join(workdir, 'sub');
    await mkdir(subdir);
    const link = join(subdir, 'etc-link');
    await symlink('/etc', link);
    const entries = (await handlers.get(IPC.SHELL_READDIR)!({}, subdir)) as {
      name: string;
      isDirectory: boolean;
      isSymlink: boolean;
    }[];
    const entry = entries.find((e) => e.name === 'etc-link');
    expect(entry).toBeDefined();
    expect(entry!.isSymlink).toBe(true);
    // /etc *is* a directory but it's outside the jail — must not be marked navigable.
    expect(entry!.isDirectory).toBe(false);
  });

  it.skipIf(isWindows)(
    'checkFile refuses a symlink whose target leaves the home jail',
    async () => {
      // The location check runs twice, before and after realpath, precisely so
      // a link sitting somewhere allowed cannot be used to probe somewhere that
      // isn't. This previously resolved the link and reported on the target.
      // /etc/hosts doesn't exist on Windows, so the dangling link reports
      // `missing` there — same reason the readFile variant above skips win32.
      const link = join(workdir, 'escape-key');
      await symlink('/etc/hosts', link);
      const result = await handlers.get(IPC.SHELL_CHECK_FILE)!({}, link);
      expect(result).toEqual({ ok: false, reason: 'forbidden' });
    },
  );

  it('readFile resolves the real target (TOCTOU-safe)', async () => {
    const target = join(workdir, 'real.txt');
    await writeFile(target, 'hello');
    const link = join(workdir, 'link.txt');
    await symlink(target, link);
    const result = (await handlers.get(IPC.SHELL_READ_FILE)!({}, link)) as {
      content: string;
      encoding: 'utf-8' | 'base64';
      size: number;
    };
    expect(result.encoding).toBe('utf-8');
    expect(result.content).toBe('hello');
    expect(result.size).toBe(5);
  });

  it.skipIf(isWindows)('readFile is anchored by O_NOFOLLOW after realpath resolution', async () => {
    // Simulates the post-validation symlink swap: a file inside the jail is
    // replaced with a symlink pointing outside. open(..., O_NOFOLLOW) must
    // refuse to follow the final-component link rather than silently reading
    // the attacker's target.
    const escapedLink = join(workdir, 'swapped');
    await symlink('/etc/hosts', escapedLink);
    // expandAndConfineToHome resolves the symlink to /etc/hosts, which is
    // caught by the jail check before reaching the open() call. This locks
    // in the behavior that out-of-jail symlinks are never read.
    await expect(handlers.get(IPC.SHELL_READ_FILE)!({}, escapedLink)).rejects.toThrow(
      /outside the home directory/,
    );
  });
});

describe('shell IPC — writeFile', () => {
  let workdir: string;

  beforeEach(async () => {
    workdir = await mkdtemp(join(homedir(), '.luna-test-write-'));
  });

  afterEach(async () => {
    await rm(workdir, { recursive: true, force: true });
  });

  it('writes content to a file inside the home directory', async () => {
    const target = join(workdir, 'test-write.txt');
    await handlers.get(IPC.SHELL_WRITE_FILE)!({}, { filePath: target, content: 'hello write' });

    const result = (await handlers.get(IPC.SHELL_READ_FILE)!({}, target)) as {
      content: string;
      encoding: 'utf-8' | 'base64';
      size: number;
    };
    expect(result.content).toBe('hello write');
    expect(result.size).toBe(11);
  });

  it('rejects writing to a path outside the home directory', async () => {
    await expect(
      handlers.get(IPC.SHELL_WRITE_FILE)!({}, { filePath: '/etc/evil.txt', content: 'evil' }),
    ).rejects.toThrow(/home directory/);
  });

  it('rejects a symlink pointing outside the home directory', async () => {
    const link = join(workdir, 'escape-write');
    await symlink('/etc/evil-target.txt', link);
    await expect(
      handlers.get(IPC.SHELL_WRITE_FILE)!({}, { filePath: link, content: 'evil' }),
    ).rejects.toThrow(/home directory/);
  });
});

describe('shell IPC — exportAuditLog', () => {
  let workdir: string;
  const baseOptions = {
    sessionId: 'session-1',
    sessionTitle: 'my session',
    bufferText: 'hello world',
    format: 'txt' as const,
  };

  beforeEach(async () => {
    workdir = await mkdtemp(join(tmpdir(), 'luna-test-audit-'));
    vi.mocked(dialog.showSaveDialog).mockReset();
  });

  afterEach(async () => {
    await rm(workdir, { recursive: true, force: true });
  });

  it('replaces an existing file at the native dialog destination', async () => {
    const filePath = join(workdir, 'audit.txt');
    await writeFile(filePath, 'old content');
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath });
    const result = await handlers.get(IPC.SHELL_EXPORT_AUDIT_LOG)!({}, baseOptions);
    expect(result).toEqual({ success: true, path: filePath });
    expect(await readFile(filePath, 'utf8')).toContain('hello world');
  });

  it('returns null when the user cancels the native dialog', async () => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: '' });
    await expect(handlers.get(IPC.SHELL_EXPORT_AUDIT_LOG)!({}, baseOptions)).resolves.toBeNull();
  });

  it('preserves an existing file when export validation fails', async () => {
    const filePath = join(workdir, 'audit.txt');
    await writeFile(filePath, 'keep this');
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath });
    await expect(
      handlers.get(IPC.SHELL_EXPORT_AUDIT_LOG)!(
        {},
        { ...baseOptions, sessionTitle: 'x'.repeat(513) },
      ),
    ).rejects.toThrow(/sessionTitle/);
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(await readFile(filePath, 'utf8')).toBe('keep this');
  });

  it('rejects an unrecognized format before asking for a destination', async () => {
    await expect(
      handlers.get(IPC.SHELL_EXPORT_AUDIT_LOG)!({}, { ...baseOptions, format: 'evil' }),
    ).rejects.toThrow(/format/);
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  });
});
