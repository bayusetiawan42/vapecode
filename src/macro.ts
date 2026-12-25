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
  VERSION: "0.5.15-opencode",
  BUILD_TIME: "",
  PACKAGE_URL: "vapecode",
  NATIVE_PACKAGE_URL: "vapecode",
  FEEDBACK_CHANNEL: "",
  ISSUES_EXPLAINER: "report the issue",
  VERSION_CHANGELOG: "",
};

// Build-time constants used throughout the source without an explicit import.
globalThis.MACRO ??= defaultMacro;

export const MACRO: Macro = globalThis.MACRO;
