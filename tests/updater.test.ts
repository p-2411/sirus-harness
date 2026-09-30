import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  checkSirusUpdate,
  isNewerVersion,
  onUpdateState,
  parsePublishedVersion,
  updateSirus,
  type UpdateCommandRunner,
  type UpdateState,
} from '../src/updater';

const temporaryDirectories: string[] = [];

function packageRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sirus-updater-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('parsePublishedVersion', () => {
  test('accepts npm JSON and plain semver output', () => {
    expect(parsePublishedVersion('"1.2.3"\n')).toBe('1.2.3');
    expect(parsePublishedVersion('1.2.3-beta.1')).toBe('1.2.3-beta.1');
  });

  test('rejects output that cannot safely become an npm package specifier', () => {
    expect(() => parsePublishedVersion('latest')).toThrow(/invalid Sirus version/);
    expect(() => parsePublishedVersion('1.2.3; echo nope')).toThrow(/invalid Sirus version/);
  });
});

describe('update availability', () => {
  test('compares stable and prerelease versions', () => {
    expect(isNewerVersion('0.1.0', '0.0.3')).toBe(true);
    expect(isNewerVersion('1.0.0', '1.0.0-beta.2')).toBe(true);
    expect(isNewerVersion('1.0.0-beta.10', '1.0.0-beta.2')).toBe(true);
    expect(isNewerVersion('0.0.3', '0.0.3')).toBe(false);
    expect(isNewerVersion('0.0.3', '0.1.0')).toBe(false);
  });

  test('checks npm without installing anything', async () => {
    const calls: string[][] = [];
    const result = await checkSirusUpdate(undefined, {
      currentVersion: '0.0.3',
      packageRoot: packageRoot(),
      run: async args => {
        calls.push([...args]);
        return { code: 0, stdout: '"0.1.0"', stderr: '' };
      },
    });
    expect(result).toEqual({ kind: 'available', running: '0.0.3', installed: '0.0.3', latest: '0.1.0' });
    expect(calls).toEqual([['view', 'sirus-harness', 'version', '--json']]);
  });
});

describe('updateSirus', () => {
  test('reports an installation that is already current without reinstalling', async () => {
    const calls: string[][] = [];
    const run: UpdateCommandRunner = async args => {
      calls.push([...args]);
      return { code: 0, stdout: '"0.0.3"\n', stderr: '' };
    };
    const notices: string[] = [];

    await expect(updateSirus(text => notices.push(text), undefined, {
      currentVersion: '0.0.3',
      packageRoot: packageRoot(),
      run,
    })).resolves.toEqual({
      updated: false,
      state: { kind: 'current', running: '0.0.3', installed: '0.0.3', latest: '0.0.3' },
    });
    expect(calls).toEqual([['view', 'sirus-harness', 'version', '--json']]);
    expect(notices).toEqual(['Checking npm for a newer Sirus release…']);
  });

  test('installs the exact published version globally', async () => {
    const calls: string[][] = [];
    const run: UpdateCommandRunner = async args => {
      calls.push([...args]);
      return calls.length === 1
        ? { code: 0, stdout: '"0.1.0"\n', stderr: '' }
        : { code: 0, stdout: 'updated 1 package', stderr: '' };
    };
    const notices: string[] = [];

    await expect(updateSirus(text => notices.push(text), undefined, {
      currentVersion: '0.0.3',
      packageRoot: packageRoot(),
      run,
    })).resolves.toMatchObject({ updated: true, state: { running: '0.0.3', latest: '0.1.0' } });
    expect(calls).toEqual([
      ['view', 'sirus-harness', 'version', '--json'],
      ['install', '--global', 'sirus-harness@0.1.0', '--no-fund', '--no-audit'],
    ]);
    expect(notices).toEqual([
      'Checking npm for a newer Sirus release…',
      'Updating Sirus 0.0.3 → 0.1.0…',
    ]);
  });

  test('does not mutate a source checkout', async () => {
    const root = packageRoot();
    mkdirSync(join(root, '.git'));
    let ran = false;

    await expect(updateSirus(undefined, undefined, {
      packageRoot: root,
      run: async () => {
        ran = true;
        return { code: 0, stdout: '', stderr: '' };
      },
    })).rejects.toThrow(/source checkout.*git pull/i);
    expect(ran).toBe(false);
  });

  test('surfaces npm lookup and install errors', async () => {
    await expect(updateSirus(undefined, undefined, {
      packageRoot: packageRoot(),
      run: async () => ({ code: 1, stdout: '', stderr: 'registry unavailable' }),
    })).rejects.toThrow('Could not check for updates: registry unavailable');

    let call = 0;
    await expect(updateSirus(undefined, undefined, {
      currentVersion: '0.0.3',
      packageRoot: packageRoot(),
      run: async () => ++call === 1
        ? { code: 0, stdout: '"0.1.0"', stderr: '' }
        : { code: 1, stdout: '', stderr: 'permission denied' },
    })).rejects.toThrow('Sirus update failed: permission denied');
  });
});

// The sidebar's notice and `/update` read one state: what runs, what is
// installed on disk, and what npm has. An install npm makes replaces the
// package this process was started from, so its package.json says what the
// next start runs.
describe('update state', () => {
  function installedRoot(version: string): string {
    const root = packageRoot();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'sirus-harness', version }));
    return root;
  }

  test('after an install the check asks for a restart and /update installs nothing more', async () => {
    const root = installedRoot('0.0.3');
    const calls: string[][] = [];
    const run: UpdateCommandRunner = async args => {
      calls.push([...args]);
      if (args[0] === 'install') writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'sirus-harness', version: '0.1.0' }));
      return { code: 0, stdout: args[0] === 'view' ? '"0.1.0"\n' : '', stderr: '' };
    };
    const options = { currentVersion: '0.0.3', packageRoot: root, run };
    const published: UpdateState[] = [];
    const stop = onUpdateState(state => published.push(state));
    try {
      expect(await checkSirusUpdate(undefined, options)).toEqual({ kind: 'available', running: '0.0.3', installed: '0.0.3', latest: '0.1.0' });
      expect(await updateSirus(undefined, undefined, options)).toMatchObject({ updated: true });
      const restart: UpdateState = { kind: 'restart', running: '0.0.3', installed: '0.1.0', latest: '0.1.0' };
      // The sidebar hears the install at once, without waiting for its next check.
      expect(published.at(-1)).toEqual(restart);
      expect(await checkSirusUpdate(undefined, options)).toEqual(restart);
      expect(await updateSirus(undefined, undefined, options)).toEqual({ updated: false, state: restart });
      expect(calls.filter(call => call[0] === 'install')).toHaveLength(1);
    } finally {
      stop();
    }
  });

  test('a source checkout is offered no update and npm is never asked', async () => {
    const root = installedRoot('0.0.3');
    mkdirSync(join(root, '.git'));
    let ran = false;
    const run: UpdateCommandRunner = async () => {
      ran = true;
      return { code: 0, stdout: '"0.1.0"', stderr: '' };
    };
    expect(await checkSirusUpdate(undefined, { currentVersion: '0.0.3', packageRoot: root, run })).toEqual({ kind: 'source', running: '0.0.3' });
    expect(ran).toBe(false);
  });
});
