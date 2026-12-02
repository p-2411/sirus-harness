export const SIRUS_SERVER = 'sirus';

const MCP_TITLE = /^mcp(?:__(.+?)__|\.([^.\s]+)\.)(\S+)$/;

export interface McpCall {
  server: string;
  tool: string;
}

export function mcpCallOf(title: string): McpCall | null {
  const mcp = MCP_TITLE.exec(title.trim());
  return mcp ? { server: mcp[1] ?? mcp[2]!, tool: mcp[3]! } : null;
}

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

export function sirusToolCall(call: { title: string; input?: unknown }): SirusToolCall | null {
  const mcp = mcpCallOf(call.title);
  if (!mcp || mcp.server !== SIRUS_SERVER) return null;
  return { tool: mcp.tool, args: callArguments(call.input) };
}
