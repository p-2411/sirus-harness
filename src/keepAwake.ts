import { spawn, type ChildProcess } from 'node:child_process';
import type { Session } from './agent_runtime/session';
import { subscribeSubagents } from './agent_runtime/tools/subagents';

let unavailable = false;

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
