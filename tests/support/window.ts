import path from 'node:path';

// Another Sirus window, as far as session ownership goes: a process of its own
// that claims a session in the data directory and keeps it until it exits or
// is killed, which is what leaves a crashed window's claim behind.
export async function otherWindow(id: string, directory: string): Promise<ReturnType<typeof Bun.spawn>> {
  const module = path.resolve(import.meta.dir, '../../src/persistence/sessionOwners.ts');
  const child = Bun.spawn([process.execPath, '-e', `
    import { claimSession } from ${JSON.stringify(module)};
    console.log(claimSession(${JSON.stringify(id)}, ${JSON.stringify(directory)}) === null ? 'claimed' : 'refused');
    process.stdin.resume();
  `], { env: process.env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  if (new TextDecoder().decode(value).trim() !== 'claimed') {
    child.kill();
    throw new Error('The other window could not claim the session.');
  }
  return child;
}

// A window that dies without letting go of anything.
export async function crash(window: ReturnType<typeof Bun.spawn>): Promise<void> {
  window.kill('SIGKILL');
  await window.exited;
}

// What another window would be told if it tried to claim the session now: the
// owner that has it, or null when the claim was its own. The window ends at
// once, so a claim it wins is left behind by a process that is gone.
export function claimFromAnotherWindow(id: string, directory: string): { pid: number } | null {
  const module = path.resolve(import.meta.dir, '../../src/persistence/sessionOwners.ts');
  const { stdout } = Bun.spawnSync([process.execPath, '-e', `
    import { claimSession } from ${JSON.stringify(module)};
    console.log(JSON.stringify(claimSession(${JSON.stringify(id)}, ${JSON.stringify(directory)})));
  `], { env: process.env });
  return JSON.parse(stdout.toString());
}
