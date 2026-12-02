import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { SIRUS_VERSION } from '../../version';
import { errorMessage } from '../../abort';
import { spawnDescription } from './agents';
import { SIRUS_SERVER } from './calls';
import { isVisible, toolRegistry, visibleTools } from './index';
import type { SubagentHost, ToolAudience } from './types';

export interface ToolSessionBinding {
  directory: string;
  memoryEnabled: () => boolean;
  hostFor(participant: string): SubagentHost | null;
  toolsFor?(requester: string): readonly string[] | undefined;
}

interface ToolSession {
  binding: ToolSessionBinding;
  token: string;
}

const sessions = new Map<string, ToolSession>();

export function registerToolSession(sessionId: string, binding: ToolSessionBinding): void {
  const token = sessions.get(sessionId)?.token ?? randomBytes(32).toString('base64url');
  sessions.set(sessionId, { binding, token });
}

export function unregisterToolSession(sessionId: string): void {
  sessions.delete(sessionId);
}

let server: http.Server | null = null;
let listening: Promise<string> | null = null;

const WORKER_REQUESTER_PREFIX = 'subagent:';

export function workerRequester(id: string): string {
  return `${WORKER_REQUESTER_PREFIX}${id}`;
}

export async function sirusMcpServerEntry(
  sessionId: string,
  requester: string,
): Promise<{ name: typeof SIRUS_SERVER; url: string; headers: { name: string; value: string }[] }> {
  const session = sessions.get(sessionId);
  if (!session) throw new Error(`Tool session ${sessionId} is not registered`);
  if (!listening) {
    const starting = listen();
    listening = starting;
    starting.catch(() => {
      if (listening === starting) listening = null;
    });
  }
  return {
    name: SIRUS_SERVER,
    url: await listening,
    headers: [
      { name: 'Authorization', value: `Bearer ${session.token}` },
      { name: 'X-Sirus-Requester', value: requester },
    ],
  };
}

export function stopSirusMcpServer(): void {
  server?.close();
  server?.closeAllConnections();
  server = null;
  listening = null;
}

function listen(): Promise<string> {
  const created = http.createServer((req, res) => { void handle(req, res); });
  created.unref();
  server = created;
  return new Promise((resolve, reject) => {
    created.once('error', reject);
    created.listen(0, '127.0.0.1', () => {
      const { port } = created.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}/mcp`);
    });
  });
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method !== 'POST') return refuse(res, 405, 'Method not allowed.');
  const session = sessionFor(req.headers.authorization);
  if (!session) return refuse(res, 401, 'Unauthorized: unknown or missing bearer token.');
  const requester = req.headers['x-sirus-requester'];
  if (typeof requester !== 'string' || !requester) return refuse(res, 400, 'Missing X-Sirus-Requester header.');

  const mcp = serverFor(session.binding, requester);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { void mcp.close(); });
  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  } catch (error) {
    if (!res.headersSent) refuse(res, 500, errorMessage(error));
  }
}

function refuse(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

function sessionFor(authorization: string | undefined): ToolSession | null {
  const token = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
  if (!token) return null;
  for (const session of sessions.values()) {
    if (tokenMatches(session.token, token)) return session;
  }
  return null;
}

function tokenMatches(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

const CLAUDE_TOOL_USE_ID = 'claudecode/toolUseId';

const MEMORY_DISABLED = 'Memory access is disabled. Use /memory on to enable it.';

function serverFor(binding: ToolSessionBinding, requester: string): Server {
  const worker = requester.startsWith(WORKER_REQUESTER_PREFIX);
  const audience: ToolAudience = worker ? { subagent: true } : {};
  const subagents = worker ? null : binding.hostFor(requester);

  const allowed = binding.toolsFor?.(requester);
  const permitted = (name: string) => allowed === undefined || allowed.some(tool =>
    tool === name || tool === `mcp__sirus__${name}` || tool === 'mcp__sirus__*');
  const mcp = new Server({ name: 'sirus', version: SIRUS_VERSION }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: visibleTools(toolRegistry, audience).filter(tool => permitted(tool.name)).map(tool => ({
      name: tool.name,
      description: tool.name === 'SpawnAgent' ? spawnDescription(binding.directory) : tool.description,
      inputSchema: {
        type: 'object',
        properties: tool.args,
        required: Object.keys(tool.args).filter(name => tool.args[name].default === undefined),
      },
    })),
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const tool = toolRegistry.find(candidate => candidate.name === params.name);
    if (!tool || !permitted(tool.name) || !isVisible(tool, audience)) {
      return failure(`Unknown tool: ${params.name}`);
    }
    if (tool.requires === 'memory' && !binding.memoryEnabled()) return failure(MEMORY_DISABLED);
    try {
      const vendorCallId = params._meta?.[CLAUDE_TOOL_USE_ID];
      const result = await tool.run(params.arguments ?? {}, {
        directory: binding.directory,
        callId: randomUUID(),
        ...(typeof vendorCallId === 'string' && vendorCallId ? { vendorCallId } : {}),
        signal: extra.signal,
        ...(subagents ? { subagents } : {}),
      });
      return { content: [{ type: 'text', text: formatToolResult(result) }] };
    } catch (error) {
      return failure(errorMessage(error));
    }
  });
  return mcp;
}

function failure(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function formatToolResult(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result === undefined) return 'Tool completed successfully.';
  return JSON.stringify(result) ?? String(result);
}
