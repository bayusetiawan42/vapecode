// Runtime stub for the private @anthropic-ai/sandbox-runtime package.
// Sandboxing is optional in this reconstruction and is not part of the first
// boot milestone.
function stub(): any {
  const fn: any = function () {
    return stub();
  };
  return new Proxy(fn, {
    get(_target, prop) {
      if (prop === "then") return undefined;
      if (prop === Symbol.toPrimitive) return () => "";
      return stub();
    },
    apply() {
      return stub();
    },
    construct() {
      return stub();
    },
  });
}

export const SandboxManager: any = stub();
export const SandboxRuntimeConfigSchema: any = stub();
export const SandboxViolationStore: any = stub();
export default stub();
