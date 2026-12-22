// Bun's `bun:bundle` feature() macro is resolved at build time. The leaked
// source was compiled with optional product features; this runtime shim lists
// the branches enabled in vapecode (auto mode classifier, Explore/Plan
// built-in subagents).
const ENABLED_FEATURES = new Set<string>([
  'TRANSCRIPT_CLASSIFIER',
  'BUILTIN_EXPLORE_PLAN_AGENTS',
  'FORK_SUBAGENT',
]);

export function feature(name: string): boolean {
  return ENABLED_FEATURES.has(name);
}
