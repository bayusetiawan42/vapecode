// Bun's `bun:bundle` feature() macro is resolved at build time. The leaked
// source was compiled with optional product features; this runtime shim keeps
// those branches disabled so the TUI can run under Node.
export function feature(_name: string): boolean {
  return false;
}
