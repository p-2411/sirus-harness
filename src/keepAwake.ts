import { spawn, type ChildProcess } from 'node:child_process';
import type { Session } from './agent_runtime/session';
import { subscribeSubagents } from './agent_runtime/tools/subagents';

// Not on macOS, or caffeinate is missing: Sirus runs as it did before.
let unavailable = false;

// Keeps the Mac from idle sleep while any session it is told to watch is
// working, a worker included, or has /rc on, so a phone can still reach it,
// and while the window serves the phone the sessions with /rc on that no
// window holds (`servesPhone`), which the phone reaches through it.
// One `caffeinate -i` covers them all; it is killed when nothing needs it, and
// by its own `-w` if Sirus dies first. A closed lid still sleeps the Mac.
//
// Which sessions to watch changes as the window opens sessions and starts new
// ones, and the `caffeinate` in the meantime depends only on whether one of
// those needs it, so `watch` swaps the list without starting it over.
export interface KeepAwake {
  watch(sessions: readonly Session[], servesPhone?: boolean): void;
  stop(): void;
}

export function keepAwake(): KeepAwake {
  let child: ChildProcess | null = null;
  let watched: readonly Session[] = [];
  let phone = false;
  let unsubscribes: (() => void)[] = [];
  const release = () => {
    child?.kill();
    child = null;
  };
  const update = () => {
    const needed = phone || watched.some(session => session.isRemote() || session.isActive());
    if (!needed) { release(); return; }
    if (child || unavailable) return;
    const started = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    const gone = () => { if (child === started) child = null; };
    started.on('error', () => { unavailable = true; gone(); });
    started.on('exit', gone);
    child = started;
  };
  const stopWatching = () => {
    for (const stop of unsubscribes) stop();
    unsubscribes = [];
  };
  const stopSubagents = subscribeSubagents(update);
  return {
    watch(sessions, servesPhone = false) {
      stopWatching();
      watched = sessions;
      phone = servesPhone;
      unsubscribes = sessions.map(session => session.subscribe(update));
      update();
    },
    stop() {
      stopWatching();
      stopSubagents();
      watched = [];
      phone = false;
      release();
    },
  };
}
