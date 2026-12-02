#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const { existsSync, statSync } = require('fs');
const path = require('path');

function bundledBun() {
  try {
    const binDir = path.join(path.dirname(require.resolve('bun/package.json')), 'bin');
    // Skip the tiny placeholder binary when bun's postinstall was skipped.
    for (const name of ['bun.exe', 'bun']) {
      const candidate = path.join(binDir, name);
      if (existsSync(candidate) && statSync(candidate).size > 1024 * 1024) {
        return candidate;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function systemBun() {
  const probe = spawnSync('bun', ['--version'], { stdio: 'ignore' });
  return probe.error ? null : 'bun';
}

const bun = bundledBun() || systemBun();
if (!bun) {
  process.stderr.write(
    'sirus: could not find a Bun runtime.\n' +
      'The bundled copy is missing (was the install run with --ignore-scripts?).\n' +
      'Install Bun from https://bun.sh and re-run, or reinstall sirus-harness.\n',
  );
  process.exit(1);
}

const entry = path.join(__dirname, '..', 'src', 'cli.ts');
const result = spawnSync(bun, ['run', entry, ...process.argv.slice(2)], { stdio: 'inherit' });

if (result.error) {
  process.stderr.write(`sirus: failed to start Bun (${bun}): ${result.error.message}\n`);
  process.exit(1);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status == null ? 1 : result.status);
