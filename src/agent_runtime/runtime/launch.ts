import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import type { McpServer } from '@agentclientprotocol/sdk';
import { dataDirectory } from '../../dataDirectory';
import { resolveClaudeCode } from '../providers/anthropic/claude-code';
import { VENDOR_INFO, type Vendor } from '../providers/catalog';
import { codexBinaryPath } from '../providers/openai/codex-account';
import type { PermissionMode } from '../types';
import type { RuntimeOptions } from './runtime';
import { claudeSkillPlugins, codexPersonalSkills, codexSkillDirectories } from './skills';

export interface SessionSpec {
  directory: string;
  systemPrompt: string;
  mcpServer: RuntimeOptions['mcpServer'];
  tools?: readonly string[];
}

export interface SessionParams {
  meta?: Record<string, unknown>;
  mcpServers: McpServer[];
  additionalDirectories?: string[];
}

export interface Launch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  mode: PermissionMode;
  modes: Record<PermissionMode, string>;
  session(spec: SessionSpec): SessionParams;
  forkNeedsResume: boolean;
  turnTokens?: 'response' | 'usage_updates';
  authenticate?: { methodId: string };
}

const require = createRequire(import.meta.url);

function adapterScript(packageName: string): string {
  const manifestPath = require.resolve(`${packageName}/package.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { bin: Record<string, string> };
  return path.join(path.dirname(manifestPath), Object.values(manifest.bin)[0]!);
}

function mcpServersFor(spec: SessionSpec): McpServer[] {
  return spec.mcpServer ? [{ type: 'http', ...spec.mcpServer }] : [];
}

function projectDirectories(directory: string): string[] {
  const directories: string[] = [];
  let current = path.resolve(directory);
  for (;;) {
    directories.unshift(current);
    if (existsSync(path.join(current, '.git'))) return directories;
    const parent = path.dirname(current);
    if (parent === current) return [path.resolve(directory)];
    current = parent;
  }
}

const CLAUDE_TOOLS_OFF = [
  'Agent', 'Task', 'SendMessage', 'ListAgents', 'TeamCreate', 'TeamDelete', 'Workflow', 'RemoteTrigger',
  'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'Monitor',
];

const CLAUDE_SKILLS_OFF = ['batch', 'code-review', 'loop', 'deep-research', 'workflow-authoring'];

function agentsPointer(directory: string): string {
  const directories = projectDirectories(directory);
  const claudeFiles = directories.flatMap(dir => [
    path.join(dir, 'CLAUDE.md'),
    path.join(dir, '.claude', 'CLAUDE.md'),
    path.join(dir, 'CLAUDE.local.md'),
  ]);
  if (claudeFiles.some(file => existsSync(file))) return '';
  const agentsFiles = directories.map(dir => path.join(dir, 'AGENTS.md')).filter(file => existsSync(file));
  if (agentsFiles.length === 0) return '';
  const files = agentsFiles.map(file => JSON.stringify(file)).join(', ');
  return `\n\n# Project instructions\nThis project keeps its agent instructions in ${files}, not in CLAUDE.md. Read ${agentsFiles.length === 1 ? 'that file' : 'those files'} before you start work here and follow ${agentsFiles.length === 1 ? 'it' : 'them'} as you would CLAUDE.md.`;
}

export const CLAUDE_MODES: Record<PermissionMode, string> = {
  ask: 'default',
  auto: 'auto',
  bypass: 'bypassPermissions',
};

async function claudeLaunch(options: RuntimeOptions, mode: PermissionMode): Promise<Launch> {
  const claudeCode = await resolveClaudeCode();
  return {
    command: process.execPath,
    args: [adapterScript('@agentclientprotocol/claude-agent-acp')],
    env: { ...options.env, CLAUDE_CODE_EXECUTABLE: claudeCode.path },
    mode,
    modes: CLAUDE_MODES,
    session: spec => ({
      meta: options.bare
        ? { systemPrompt: spec.systemPrompt, claudeCode: { options: { tools: [], settingSources: [] } } }
        : {
          systemPrompt: { append: spec.systemPrompt + agentsPointer(spec.directory) },
          claudeCode: {
            options: {
              ...(spec.tools !== undefined ? { tools: spec.tools } : {}),
              disallowedTools: [...CLAUDE_TOOLS_OFF, ...(spec.tools !== undefined
                && !spec.tools.some(tool => tool.startsWith('mcp__')) ? ['mcp__*'] : [])],
              settings: { skillOverrides: Object.fromEntries(CLAUDE_SKILLS_OFF.map(name => [name, 'off'])) },
              plugins: claudeSkillPlugins(spec.directory),
            },
            emitRawSDKMessages: [{ type: 'system', subtype: 'init' }],
          },
        },
      mcpServers: mcpServersFor(spec),
    }),
    forkNeedsResume: true,
    turnTokens: 'response',
  };
}

// codex-acp has no stricter mode; "read-only" still permits workspace writes.
export const CODEX_MODES: Record<PermissionMode, string> = {
  ask: 'read-only',
  auto: 'agent',
  bypass: 'agent-full-access',
};

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

function linkCodexSkills(profileHome: string | undefined, directory: string): void {
  const userHome = process.env[VENDOR_INFO.gpt.profileDirEnv] || path.join(os.homedir(), '.codex');
  if (!profileHome || path.resolve(profileHome) === path.resolve(userHome)) return;
  if (!isSirusProfile(profileHome)) return;
  const data = path.resolve(dataDirectory());
  const source = path.resolve(userHome, 'skills');
  const target = path.resolve(profileHome, 'skills');
  try {
    // Refuse to follow symlinks out of Sirus's data directory.
    let current = target;
    for (;;) {
      try {
        if (lstatSync(current).isSymbolicLink()) return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (current === data) break;
      current = path.dirname(current);
    }
    const skills = codexPersonalSkills(directory);
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(target)) {
      const link = path.join(target, name);
      if (!lstatSync(link).isSymbolicLink()) continue;
      const destination = path.resolve(target, readlinkSync(link));
      if (destination === path.join(source, name) && (!skills.has(name) || !existsSync(link))) unlinkSync(link);
    }
    for (const [name, skill] of skills) {
      const link = path.join(target, name);
      try {
        lstatSync(link);
      } catch {
        symlinkSync(skill, link, LINK_TYPE);
      }
    }
  } catch {
  }
}

function codexLaunch(options: RuntimeOptions, mode: PermissionMode): Launch {
  const codex = codexBinaryPath();
  if (!options.bare) linkCodexSkills(options.env[VENDOR_INFO.gpt.profileDirEnv], options.directory);
  const additionalDirectories = options.bare ? undefined : codexSkillDirectories(options.directory);
  const config = options.bare
    ? { instructions: options.systemPrompt, project_doc_max_bytes: 0 }
    : {
      developer_instructions: options.systemPrompt,
      suppress_unstable_features_warning: true,
      features: {
        // Codex restricts request_user_input to plan mode without this flag.
        default_mode_request_user_input: true,
        multi_agent: false,
      },
    };
  return {
    command: process.execPath,
    args: [adapterScript('@agentclientprotocol/codex-acp')],
    env: {
      ...options.env,
      CODEX_CONFIG: JSON.stringify(config),
      INITIAL_AGENT_MODE: CODEX_MODES[mode],
      NO_BROWSER: '1',
      ...(codex ? { CODEX_PATH: codex } : {}),
    },
    mode,
    modes: CODEX_MODES,
    session: spec => ({
      mcpServers: mcpServersFor(spec),
      ...(additionalDirectories ? { additionalDirectories } : {}),
    }),
    // codex-acp 1.13.1 unsubscribes forked threads until session/resume.
    forkNeedsResume: true,
    turnTokens: 'usage_updates',
    // Codex api-key auth overwrites profile credentials; restrict to Sirus-managed profiles.
    ...(options.env[VENDOR_INFO.gpt.credentialEnv] && isSirusProfile(options.env[VENDOR_INFO.gpt.profileDirEnv])
      ? { authenticate: { methodId: 'api-key' } }
      : {}),
  };
}

function isSirusProfile(directory: string | undefined): boolean {
  return directory !== undefined && path.resolve(directory).startsWith(path.resolve(dataDirectory()) + path.sep);
}

const LAUNCHES: Record<Vendor, (options: RuntimeOptions, mode: PermissionMode) => Launch | Promise<Launch>> = {
  claude: claudeLaunch,
  gpt: codexLaunch,
};

export function startingMode(options: Pick<RuntimeOptions, 'bare' | 'readOnly' | 'permissionMode'>): PermissionMode {
  return options.bare || options.readOnly ? 'ask' : options.permissionMode;
}

export async function launchFor(options: RuntimeOptions): Promise<Launch> {
  return LAUNCHES[options.vendor](options, startingMode(options));
}
