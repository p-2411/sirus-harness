// Reading a vendor's report of a call back into the tool it ran. The vendors
// reach Sirus's tools over MCP and each reports the call its own way, so
// everything that needs to know "was this SaveMemory, and with what" asks
// here: the SpawnAgent row, a call's label, a worker's report.

// The name Sirus's own MCP server goes by (`sirusMcpServerEntry`).
export const SIRUS_SERVER = 'sirus';

// A tool the vendor reached over MCP, under its MCP name: Claude's
// `mcp__server__tool`, codex-acp's `mcp.server.tool`.
const MCP_TITLE = /^mcp(?:__(.+?)__|\.([^.\s]+)\.)(\S+)$/;

export interface McpCall {
  server: string;
  tool: string;
}

// The server and tool an MCP call's title names; null for any other call.
export function mcpCallOf(title: string): McpCall | null {
  const mcp = MCP_TITLE.exec(title.trim());
  return mcp ? { server: mcp[1] ?? mcp[2]!, tool: mcp[3]! } : null;
}

// The arguments of an MCP call: codex-acp wraps them with the server and the
// tool's name, Claude sends them as they are.
export function callArguments(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return {};
  const wrapped = input as { server?: unknown; tool?: unknown; arguments?: unknown };
  if (typeof wrapped.server === 'string' && typeof wrapped.tool === 'string') {
    const args = wrapped.arguments;
    return args !== null && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
  }
  return input as Record<string, unknown>;
}

export interface SirusToolCall {
  tool: string;
  args: Record<string, unknown>;
}

// Which of Sirus's own tools a call ran, and with which arguments; null for
// a call to anything else.
export function sirusToolCall(call: { title: string; input?: unknown }): SirusToolCall | null {
  const mcp = mcpCallOf(call.title);
  if (!mcp || mcp.server !== SIRUS_SERVER) return null;
  return { tool: mcp.tool, args: callArguments(call.input) };
}
