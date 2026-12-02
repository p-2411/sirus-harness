import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Bun auto-loads .env into test runs; strip keys so tests start signed out.
delete process.env.ANTHROPIC_API;
delete process.env.OPENAI_SECRET;

const home = mkdtempSync(path.join(tmpdir(), 'sirus-test-'));
process.env.HOME = home;
process.env.SIRUS_DATA_DIR = path.join(home, 'data');
delete process.env.CODEX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;
// Point at a nonexistent binary so tests never probe or launch a real Claude CLI.
process.env.CLAUDE_CODE_EXECUTABLE = path.join(home, 'claude');
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
