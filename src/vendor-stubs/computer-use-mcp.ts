// Stub for the private @ant/computer-use-mcp package (and its subpaths).
// Computer-use tools are platform-specific and disabled in this reconstruction.
export const DEFAULT_GRANT_FLAGS = 0;
export const API_RESIZE_PARAMS = { maxWidth: 1280, maxHeight: 1280 };

export function bindSessionContext(..._args: any[]): any {
  return undefined;
}

export function buildComputerUseTools(..._args: any[]): any[] {
  return [];
}

export function createComputerUseMcpServer(..._args: any[]): any {
  return {
    connect: async () => {},
    close: async () => {},
  };
}

export function targetImageSize(..._args: any[]): { width: number; height: number } {
  return { width: 0, height: 0 };
}

export function getSentinelCategory(..._args: any[]): any {
  return undefined;
}
