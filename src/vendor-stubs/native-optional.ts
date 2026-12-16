// Stubs for optional native NAPI modules that are not published separately.
// Features that depend on them (voice capture, modifier keys, URL handler,
// native image processing) degrade to no-ops until a real implementation is
// wired in.
export function prewarm(): void {}

export function isModifierPressed(_name: string): boolean {
  return false;
}

export async function waitForUrlEvent(_timeoutMs?: number): Promise<any> {
  return undefined;
}

export function getNativeModule(): any {
  return undefined;
}

export function startCapture(..._args: any[]): any {
  return undefined;
}

export function stopCapture(..._args: any[]): any {
  return undefined;
}

export default undefined;
