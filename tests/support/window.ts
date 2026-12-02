import path from 'node:path';
import { PHONE_SERVER, type Claimant } from '../../src/persistence/sessionOwners';

const OWNERS = path.resolve(import.meta.dir, '../../src/persistence/sessionOwners.ts');
const SESSIONS = path.resolve(import.meta.dir, '../../src/persistence/sessions.ts');

type Window = ReturnType<typeof Bun.spawn>;

function claimantCode(id: Claimant): string {
  return id === PHONE_SERVER ? 'PHONE_SERVER' : JSON.stringify(id);
}

function windowProgram(id: Claimant, directory: string): string {
  return `
    import { PHONE_SERVER, claimSession, releaseAllSessions, releaseSession } from ${JSON.stringify(OWNERS)};
    import { deleteSessionSnapshot, loadSessionSnapshot, saveSessionSnapshot } from ${JSON.stringify(SESSIONS)};
    const directory = ${JSON.stringify(directory)};
    console.log(claimSession(${claimantCode(id)}, directory) === null ? 'claimed' : 'refused');
    for await (const line of console) {
      const [command, id, ...rest] = line.split(' ');
      if (command === 'delete') console.log(deleteSessionSnapshot(id, directory) ? 'deleted' : 'kept');
      if (command === 'rename') {
        const snapshot = loadSessionSnapshot(id, directory);
        console.log(snapshot && 'revision' in saveSessionSnapshot({ ...snapshot, name: rest.join(' ') }, directory) ? 'saved' : 'refused');
      }
      if (command === 'release') {
        releaseSession(id, directory);
        console.log('released');
      }
      if (command === 'quit') {
        releaseAllSessions(directory);
        process.exit(0);
      }
    }
  `;
}

async function nextLine(window: Window): Promise<string> {
  const reader = (window.stdout as ReadableStream<Uint8Array>).getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(value).trim();
}

export async function otherWindow(
  id: Claimant,
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Window> {
  const child = Bun.spawn([process.execPath, '-e', windowProgram(id, directory)],
    { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  if (await nextLine(child) !== 'claimed') {
    child.kill();
    throw new Error('The other window could not claim the session.');
  }
  return child;
}

async function tell(window: Window, command: string): Promise<string> {
  const input = window.stdin as import('bun').FileSink;
  input.write(`${command}\n`);
  await input.flush();
  return nextLine(window);
}

export async function deleteFrom(window: Window, id: string): Promise<boolean> {
  return await tell(window, `delete ${id}`) === 'deleted';
}

export async function renameFrom(window: Window, id: string, name: string): Promise<boolean> {
  return await tell(window, `rename ${id} ${name}`) === 'saved';
}

export async function letGoFrom(window: Window, id: string): Promise<void> {
  await tell(window, `release ${id}`);
}

export async function quit(window: Window): Promise<void> {
  const input = window.stdin as import('bun').FileSink;
  input.write('quit\n');
  await input.flush();
  await window.exited;
}

export async function crash(window: Window): Promise<void> {
  window.kill('SIGKILL');
  await window.exited;
}

export async function unreapedWindow(id: string, directory: string): Promise<{ pid: number; die: () => Promise<void>; end: () => void }> {
  const parent = Bun.spawn([process.execPath, '-e', `
    import { spawn } from 'node:child_process';
    import { readSync } from 'node:fs';
    const window = spawn(process.execPath, ['-e', ${JSON.stringify(windowProgram(id, directory))}], { stdio: ['pipe', 'pipe', 'inherit'] });
    window.stdout.once('data', () => {
      // A string: a number is printed in colour where the run has colour on.
      console.log(String(window.pid));
      // Blocked, the parent collects nothing, until its input ends: when the
      // test ends it, or when the test run is gone without doing so. Then it
      // exits and its window, whose input it was, goes with it.
      while (readSync(0, Buffer.alloc(1)) > 0) { /* nothing is sent */ }
      process.exit(0);
    });
  `], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const pid = Number(await nextLine(parent));
  const die = async () => {
    process.kill(pid, 'SIGKILL');
    for (;;) {
      const { stdout } = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]);
      if (stdout.toString().trim().startsWith('Z')) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  return { pid, die, end: () => parent.kill('SIGKILL') };
}

export async function zombieWindow(id: string, directory: string): Promise<{ pid: number; end: () => void }> {
  const window = await unreapedWindow(id, directory);
  await window.die();
  return window;
}

export function claimFromAnotherWindow(id: Claimant, directory: string): { pid: number } | null {
  const { stdout } = Bun.spawnSync([process.execPath, '-e', `
    import { PHONE_SERVER, claimSession } from ${JSON.stringify(OWNERS)};
    console.log(JSON.stringify(claimSession(${claimantCode(id)}, ${JSON.stringify(directory)})));
  `], { env: process.env });
  return JSON.parse(stdout.toString());
}
