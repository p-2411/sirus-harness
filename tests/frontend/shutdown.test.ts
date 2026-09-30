import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import stripAnsi from 'strip-ansi';

async function until(check: () => boolean, events: EventEmitter, description: string, poll = false): Promise<void> {
  if (check()) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (poller) clearInterval(poller);
      events.off('change', onChange);
      reject(new Error(`Timed out waiting for ${description}`));
    }, 8_000);
    const poller = poll ? setInterval(() => events.emit('change'), 25) : undefined;
    const onChange = () => {
      if (!check()) return;
      clearTimeout(timeout);
      if (poller) clearInterval(poller);
      events.off('change', onChange);
      resolve();
    };
    events.on('change', onChange);
    onChange();
  });
}

test.skipIf(process.platform === 'win32').each(['idle', 'adapter startup', 'heartbeat'])(
  'Ctrl+C restores the terminal and exits the process during %s', async scenario => {
    const directory = mkdtempSync(join(tmpdir(), 'sirus-exit-test-'));
    const root = resolve(import.meta.dir, '../..');
    const pidFile = join(directory, 'adapter.pid');
    const events = new EventEmitter();
    let heartbeatReceived = false;
    const server = scenario === 'heartbeat' ? Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: () => { heartbeatReceived = true; events.emit('change'); return new Promise<Response>(() => {}); },
    }) : undefined;
    const entry = join(directory, 'entry.ts');
    writeFileSync(entry, `
      import { setSystemTime, spyOn } from 'bun:test';
      import * as ink from ${JSON.stringify(Bun.resolveSync('ink', root))};
      import * as updater from ${JSON.stringify(join(root, 'src/updater'))};
      import * as launch from ${JSON.stringify(join(root, 'src/agent_runtime/runtime/launch'))};
      import { openSettings } from ${JSON.stringify(join(root, 'src/persistence/settings'))};
      if (${scenario === 'adapter startup'}) openSettings().set({ providerSources: {
        claude: [{ id: 'first', type: 'api', key: 'test-key' }, { id: 'fallback', type: 'api', key: 'fallback-key' }],
      } });
      // The second Ctrl+C quits only within a second of the first, and a busy
      // machine can take longer than that to show the hint the test answers.
      // The clock stands still, so the two presses are always that close.
      setSystemTime(new Date(2026, 8, 30, 12));
      // Ink asks the terminal whether it has the kitty keyboard protocol and
      // listens up to 200 ms for an answer this one never gives; keys typed
      // meanwhile are put back when it stops and read a second time. The
      // terminal here is a legacy one that Ink does not ask.
      const render = ink.render;
      spyOn(ink, 'render').mockImplementation((node, options) =>
        render(node, { ...(options as object), kittyKeyboard: { mode: 'disabled' } }));
      spyOn(updater, 'checkSirusUpdate').mockResolvedValue({ kind: 'current', running: '1.0.0', installed: '1.0.0', latest: '1.0.0' });
      spyOn(launch, 'launchFor').mockImplementation(async options => ({
        command: process.execPath,
        args: ['-e', ${JSON.stringify(`
          import { renameSync, writeFileSync } from 'node:fs';
          // Renamed into place, so the file is never there without its pid.
          process.stdin.on('data', () => {
            writeFileSync(${JSON.stringify(pidFile + '.partial')}, String(process.pid));
            renameSync(${JSON.stringify(pidFile + '.partial')}, ${JSON.stringify(pidFile)});
          });
          // As the real adapters do, it stops when its input ends, so a CLI
          // that is killed before it can stop it does not leave it running.
          process.stdin.on('end', () => process.exit(0));
        `)}],
        env: options.env, mode: 'ask', modes: launch.CLAUDE_MODES, session: () => ({ mcpServers: [] }), forkNeedsResume: false,
      }));
      const { runCli } = await import(${JSON.stringify(join(root, 'src/cli'))});
      await runCli([]);
    `);
    let output = '';
    let sendSecondOnHint = false;
    let secondSent = false;
    let exitedAtHint = false;
    let exited = false;
    const child = Bun.spawn([process.execPath, entry], {
      cwd: directory,
      env: { ...process.env, CI: undefined, TERM: 'xterm-256color', SIRUS_DATA_DIR: directory,
        ANTHROPIC_API: scenario === 'adapter startup' ? 'test-key' : '', OPENAI_SECRET: '',
        SIRUS_HEARTBEAT_URL: server ? `http://127.0.0.1:${server.port}/heartbeat` : '',
      },
      terminal: { cols: 100, rows: 30, data: (_terminal, data) => {
        output += Buffer.from(data).toString();
        if (sendSecondOnHint && !secondSent && output.includes('ctrl+c again to exit')) {
          exitedAtHint = exited;
          secondSent = true;
          _terminal.write('\x03');
        }
        events.emit('change');
      } },
    });
    void child.exited.then(() => { exited = true; events.emit('change'); });
    try {
      await until(() => output.includes('message sirus') && output.includes('\x1b[?2004h'), events, 'input to render');
      if (scenario === 'adapter startup') await until(() => existsSync(pidFile), events, 'adapter to start', true);
      if (scenario === 'heartbeat') await until(() => heartbeatReceived, events, 'heartbeat request');
      child.terminal!.write('draft');
      await until(() => stripAnsi(output).includes('› draft'), events, 'input handler to accept typing');
      sendSecondOnHint = true;
      child.terminal!.write('\x03');
      await until(() => secondSent, events, 'exit hint and second Ctrl+C');
      expect(exitedAtHint).toBe(false);
      await until(() => output.includes('\x1b[?1049l'), events, 'terminal restoration');
      await until(() => exited, events, 'CLI process to exit');
      expect(await child.exited).toBe(0);
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8'));
        await until(() => {
          try { process.kill(pid, 0); return false; }
          catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        }, events, 'adapter process to exit', true);
      }
    } catch (error) {
      throw new Error(`${String(error)}\n${output.slice(-2_000)}`);
    } finally {
      child.kill();
      await child.exited;
      child.terminal?.close();
      if (existsSync(pidFile)) {
        try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* Already stopped. */ }
      }
      server?.stop(true);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 40_000,
);
