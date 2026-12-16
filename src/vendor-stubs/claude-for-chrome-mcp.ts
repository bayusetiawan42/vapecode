// Stub for the private @ant/claude-for-chrome-mcp package.
// The browser-extension bridge is optional and not part of the boot milestone.
export const BROWSER_TOOLS: Array<{ name: string }> = [];

export function createClaudeForChromeMcpServer(..._args: any[]): any {
  return {
    connect: async () => {},
    close: async () => {},
  };
}
