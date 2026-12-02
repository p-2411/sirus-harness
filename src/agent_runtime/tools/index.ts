import { agentTools } from './agents';
import { memoryTools } from './memories';
import type { Tool, ToolAudience } from './types';

export const toolRegistry: Tool[] = [
  ...memoryTools,
  ...agentTools,
];

export function isVisible(tool: Tool, audience: ToolAudience): boolean {
  return !(audience.subagent && tool.audience?.subagent === false);
}

export function visibleTools(tools: readonly Tool[], audience: ToolAudience): Tool[] {
  return tools.filter(tool => isVisible(tool, audience));
}
