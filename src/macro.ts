export type Macro = {
  VERSION: string;
  BUILD_TIME: string;
  PACKAGE_URL: string;
  NATIVE_PACKAGE_URL: string;
  FEEDBACK_CHANNEL: string;
  ISSUES_EXPLAINER: string;
  VERSION_CHANGELOG: string;
};

declare global {
  // eslint-disable-next-line no-var
  var MACRO: Macro;
}

const defaultMacro: Macro = {
  VERSION: "0.5.25",
  BUILD_TIME: "",
  PACKAGE_URL: "vapecode",
  NATIVE_PACKAGE_URL: "vapecode",
  FEEDBACK_CHANNEL: "",
  ISSUES_EXPLAINER: "report the issue",
  VERSION_CHANGELOG: "",
};

// Build-time constants used throughout the source without an explicit import.
//
// Only trust a preloaded globalThis.MACRO when this module itself was loaded
// from the dev source tree. Bun auto-loads $cwd/bunfig.toml (and its preload)
// even in compiled binaries and standalone bundles, so running a released
// binary inside this repo used to pick up the repo's src/macro.ts — the old
// binary reported the new version and PACKAGE_URL/BUILD_TIME leaked too.
// In bundles this module is inlined (URL is the bundle/$bunfs path, never
// .../src/macro.ts), so the baked defaultMacro always wins there.
const fromDevSource = /\/src\/macro\.tsx?(?:$|[?#])/.test(import.meta.url);
if (!fromDevSource || globalThis.MACRO === undefined) {
  globalThis.MACRO = defaultMacro;
}

export const MACRO: Macro = globalThis.MACRO;
