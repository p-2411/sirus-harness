import path from 'node:path';

const OWNERS = path.resolve(import.meta.dir, '../../src/persistence/sessionOwners.ts');
const SESSIONS = path.resolve(import.meta.dir, '../../src/persistence/sessions.ts');

type Window = ReturnType<typeof Bun.spawn>;

// What another window runs: it claims the session, says so, and then answers
// commands on its input until it exits or is killed.
function windowProgram(id: string, directory: string): string {
  return `
    import { claimSession } from ${JSON.stringify(OWNERS)};
    import { deleteSessionSnapshot } from ${JSON.stringify(SESSIONS)};
    console.log(claimSession(${JSON.stringify(id)}, ${JSON.stringify(directory)}) === null ? 'claimed' : 'refused');
    for await (const line of console) {
      if (line.startsWith('delete ')) console.log(deleteSessionSnapshot(line.slice(7), ${JSON.stringify(directory)}) ? 'deleted' : 'kept');
    }
  `;
}

async function nextLine(window: Window): Promise<string> {
  const reader = (window.stdout as ReadableStream<Uint8Array>).getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(value).trim();
}

// Another Sirus window, as far as session ownership goes: a process of its own
// that claims a session in the data directory and keeps it until it exits or
// is killed, which is what leaves a crashed window's claim behind. It can be
// told to delete a session, as its owner may (see `deleteFrom`), and `env`
// sets what it runs with, for a window in another time zone.
export async function otherWindow(
  id: string,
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

// The window that owns a session deletes it, and says whether it was deleted.
export async function deleteFrom(window: Window, id: string): Promise<boolean> {
  const input = window.stdin as import('bun').FileSink;
  input.write(`delete ${id}\n`);
  await input.flush();
  return await nextLine(window) === 'deleted';
}

// A window that dies without letting go of anything.
export async function crash(window: Window): Promise<void> {
  window.kill('SIGKILL');
  await window.exited;
}

// A window that has died and not been collected: a process that has exited
// stays a zombie until its parent looks, and this one's parent never does. Its
// claim was made while it ran. `end` gets rid of the parent, and with it the
// zombie.
export async function zombieWindow(id: string, directory: string): Promise<{ pid: number; end: () => void }> {
  const parent = Bun.spawn([process.execPath, '-e', `
    import { spawn } from 'node:child_process';
    const window = spawn(process.execPath, ['-e', ${JSON.stringify(windowProgram(id, directory))}], { stdio: ['pipe', 'pipe', 'inherit'] });
    window.stdout.once('data', () => {
      // A string: a number is printed in colour where the run has colour on.
      console.log(String(window.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  `], { stdout: 'pipe', stderr: 'pipe' });
  const pid = Number(await nextLine(parent));
  process.kill(pid, 'SIGKILL');
  for (;;) {
    const { stdout } = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]);
    if (stdout.toString().trim().startsWith('Z')) return { pid, end: () => parent.kill('SIGKILL') };
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// What another window would be told if it tried to claim the session now: the
// owner that has it, or null when the claim was its own. The window ends at
// once, so a claim it wins is left behind by a process that is gone.
export function claimFromAnotherWindow(id: string, directory: string): { pid: number } | null {
  const { stdout } = Bun.spawnSync([process.execPath, '-e', `
    import { claimSession } from ${JSON.stringify(OWNERS)};
    console.log(JSON.stringify(claimSession(${JSON.stringify(id)}, ${JSON.stringify(directory)})));
  `], { env: process.env });
  return JSON.parse(stdout.toString());
}
