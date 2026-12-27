// /connect panel, following DESIGN.md slash-command conventions:
// one <Pane> frame, bold claude title, grouped sections, Byline footer
// hints. Modeled on OpenCode's DialogIntegration flow (provider list ->
// manage -> method -> form -> prompt) but rendered with Vapecode's
// Pane/Dialog primitives: exactly one frame at any time. The auth logic
// itself stays in src/services/provider/connect.ts; this panel is
// presentation plus step orchestration only.
//
// Steps:
//   list    searchable provider list with connection status
//   manage  existing credential for the chosen provider (disconnect)
//   method  auth method choice (device OAuth vs API key for OpenCode;
//           API key for BYOK providers)
//   form    extra fields for the method, via the generic Form machine
//   key     masked API key prompt (BYOK), written to opencode.json
//   oauth   device OAuth, driven by useOpenCodeDeviceAuth (gated by
//           `enabled` so no device code is requested before submit)
//
// Esc cancels the current step's in-flight work (abort), matching the
// reference: closing the panel mid-OAuth cancels the attempt instead of
// leaving it orphaned.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  existsSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';
import { Box, Link, Text, useInput } from '../../ink.js';
import { setClipboard } from '../../ink/termio/osc.js';
import { Pane } from '../design-system/Pane.js';
import { Byline } from '../design-system/Byline.js';
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js';
import { FuzzyPicker } from '../design-system/FuzzyPicker.js';
import { Select } from '../CustomSelect/select.js';
import TextInput from '../TextInput.js';
import { LoadingState } from '../design-system/LoadingState.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js';
import { useKeybinding } from '../../keybindings/useKeybinding.js';
import {
  activateOpenCodeConnectCredential,
  getOpenCodeConnectStatus,
  listOpenCodeConnectAccounts,
  readOpenCodeConnectCredential,
  removeOpenCodeConnectCredential,
  revokeOpenCodeConnectCredentialById,
  updateOpenCodeConnectCredential,
  type OpenCodeConnectTarget,
} from '../../services/provider/connect.js';
import {
  activateBucket,
  addApiKeyBucket,
  clearBucketCooldown,
  getBucketHealth,
  getBucketMaxRotations,
  getProviderRotationStateForUi,
  isBucketAutoRotateEnabled,
  listProviderBuckets,
  listProviderBucketViews,
  removeBucket,
  renameBucket,
  setBucketEnabled,
  type ProviderBucketEntry,
} from '../../services/provider/buckets.js';
import { ProgressBar } from '../design-system/ProgressBar.js';
import { formatDuration, formatResetTime } from '../../utils/ui/format.js';
import { useOpenCodeDeviceAuth } from '../OpenCodeSignIn.js';
import { resolveProviderDefinition } from '../../services/provider/registry.js';
import {
  getOpenCodeConfigDir,
  getProviderConnectionSync,
  hasOpenCodeModelAccessSync,
  loadOpenCodeConfig,
} from '../../services/provider/config.js';

export type ConnectPanelProps = {
  onDone: (result?: string, options?: { display?: string }) => void;
  target?: OpenCodeConnectTarget;
  skipBrowser?: boolean;
  /** Compact variant for onboarding: skip the list, go straight to OAuth. */
  oauthOnly?: boolean;
  hideBorder?: boolean;
  /**
   * Seed provider (deep link from the model picker or `/connect <id>`).
   * The panel opens on that provider's landing step instead of the list.
   */
  providerID?: string;
};

/**
 * Landing step for a freshly opened provider, shared by the list selection
 * and the deep-link seed so both entry points behave identically.
 */
export function resolveInitialConnectStep(providerID: string, connected: boolean): Step {
  if (connected) return 'manage';
  return providerID === 'opencode' ? 'method' : 'key';
}

type Step = 'list' | 'manage' | 'method' | 'form' | 'key' | 'oauth' | 'done';
type Method = 'oauth' | 'key';

type ProviderRow = {
  id: string;
  name: string;
  status: 'connected' | 'signin' | 'env-only';
  /** Structured status label. Env var names never reach the list rows. */
  statusLabel: string;
  detail?: string;
  hasOAuth: boolean;
  envHint: string;
};

const STATUS_COLUMN_WIDTH = 18;

function providerStatusLabel(row: ProviderRow): string {
  if (row.status === 'connected') return 'Connected';
  if (row.status === 'signin') return 'Sign in required';
  return 'API key setup';
}

/** Bucket summary for a provider-list detail (e.g. "3 buckets · 2 ready"). */
function bucketSummaryDetail(providerID: string): string | undefined {
  const views = listProviderBucketViews(providerID);
  if (views.length === 0) return undefined;
  const now = Date.now();
  const ready = views.filter(v => v.bucket.enabled && isBucketViewReady(v.bucket, v.health, now)).length;
  const cooldown = views.filter(v => v.health.status === 'cooldown' && (v.health.cooldownUntil ?? 0) > now).length;
  const parts = [`${views.length} bucket${views.length === 1 ? '' : 's'}`];
  if (cooldown > 0) parts.push(`${ready} ready · ${cooldown} cooldown`);
  else parts.push(`${ready} ready`);
  return parts.join(' · ');
}

function isBucketViewReady(
  bucket: ProviderBucketEntry,
  health: { status: string; cooldownUntil?: number },
  now = Date.now(),
): boolean {
  if (!bucket.enabled) return false;
  if (health.status === 'auth-error') return false;
  if (health.status === 'cooldown' && health.cooldownUntil !== undefined && health.cooldownUntil > now) return false;
  return true;
}

const BYOK_PROVIDERS = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'openrouter',
  'kilo',
  'zenmux',
  'orcarouter',
  'tokenrouter',
  'opencode-go',
  '9router',
] as const;

function discoverProviders(): ProviderRow[] {
  const rows: ProviderRow[] = [];
  const connectStatus = getOpenCodeConnectStatus();
  const config = loadOpenCodeConfig();

  const openCodeBuckets = listProviderBuckets('opencode');
  const opencodeConnected = connectStatus.connected || openCodeBuckets.length > 0;
  rows.push({
    id: 'opencode',
    name: 'OpenCode',
    status: opencodeConnected ? 'connected' : 'signin',
    statusLabel: opencodeConnected ? 'Connected' : 'Sign in required',
    detail: openCodeBuckets.length > 0
      ? bucketSummaryDetail('opencode')
      : connectStatus.connected
        ? [connectStatus.email, connectStatus.orgName].filter(Boolean).join(' · ') || undefined
        : 'Console, Zen, and Go share one sign-in',
    hasOAuth: true,
    envHint: 'OPENCODE_API_KEY',
  });

  const byokRow = (id: string): ProviderRow => {
    const definition = resolveProviderDefinition(id);
    // 9Router's local base URL alone is not a credential: `/v1/models` answers
    // without a key, but inference needs the key from its dashboard.
    const connected =
      id === '9router'
        ? (() => {
            const connection = getProviderConnectionSync(id);
            return connection.connected && !connection.local;
          })()
        : hasOpenCodeModelAccessSync({
            providerID: id,
            provider: config.providers[id],
          });
    return {
      id,
      name: definition.name,
      status: connected ? 'connected' : 'env-only',
      statusLabel: connected ? 'Connected' : 'API key setup',
      detail: bucketSummaryDetail(id),
      hasOAuth: false,
      envHint: definition.auth.env[0] ?? `${id.toUpperCase()}_API_KEY`,
    };
  };

  for (const id of BYOK_PROVIDERS) {
    rows.push(byokRow(id));
  }
  // Providers from the user's own config that are not on the built-in list
  // still get a row, so they can be connected (or managed) from this panel.
  for (const id of Object.keys(config.providers)) {
    if (id === 'opencode' || rows.some(row => row.id === id)) continue;
    rows.push(byokRow(id));
  }
  return rows;
}

/**
 * Persist a BYOK API key into the trusted user config
 * (providers.<id>.options.apiKey), the exact field
 * getConfiguredProviderApiKey reads. Read-merge-write, atomic via temp
 * file + rename, never touches project-discovered config. A malformed
 * existing config aborts the write instead of being silently replaced:
 * overwriting it would discard every other provider and setting.
 */
export function writeProviderApiKeyToConfig(providerID: string, apiKey: string): string {
  const dir = getOpenCodeConfigDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'opencode.json');
  let root: Record<string, any> = {};
  if (existsSync(path)) {
    root = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      throw new Error(`Config at ${path} is not a JSON object; refusing to overwrite it.`);
    }
  }
  const providers = (root.providers ?? root.provider ?? {}) as Record<string, any>;
  const existing = providers[providerID] ?? {};
  providers[providerID] = {
    ...existing,
    options: { ...(existing.options ?? {}), apiKey },
  };
  root.providers = providers;
  delete root.provider;
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  return path;
}

export function ConnectPanel({
  onDone,
  target = 'console',
  skipBrowser = false,
  oauthOnly = false,
  hideBorder = false,
  providerID: seedProviderID,
}: ConnectPanelProps): React.ReactNode {
  // Deep-link seed: open directly on the seeded provider's landing step
  // (manage when connected, otherwise its connect prompt), same as picking
  // the row in the list. `oauthOnly` keeps priority for onboarding.
  const [initialStep] = useState<Step>(() => {
    if (oauthOnly) return 'oauth';
    if (!seedProviderID || seedProviderID === 'opencode') return 'list';
    const row = discoverProviders().find(p => p.id === seedProviderID);
    return row
      ? resolveInitialConnectStep(seedProviderID, row.status === 'connected')
      : 'list';
  });
  const [step, setStep] = useState<Step>(initialStep);
  const [providerID, setProviderID] = useState<string>(seedProviderID ?? 'opencode');
  const [method, setMethod] = useState<Method>('oauth');
  const [oauthTarget, setOauthTarget] = useState<OpenCodeConnectTarget>(target);
  const [oauthSkipBrowser, setOauthSkipBrowser] = useState<boolean>(skipBrowser);
  const [error, setError] = useState<string | undefined>(undefined);
  const [textActive, setTextActive] = useState(false);
  const finished = useRef(false);

  // Text ownership: while any child text field is focused (masked key
  // prompt, manage rename, provider search), the panel-level Esc/Ctrl-C
  // handlers must stay out of the way. `confirm:no` also binds `n`, so
  // an ungated panel handler would cancel the whole command when the
  // user types the letter n into a rename label. Children report
  // ownership via onTextActiveChange.
  const keyOrRenameActive = step === 'key' || textActive;
  const exitState = useExitOnCtrlCDWithKeybindings(undefined, undefined, !keyOrRenameActive);

  const finish = useCallback(
    (message: string) => {
      if (finished.current) return;
      finished.current = true;
      onDone(message, { display: 'system' });
    },
    [onDone],
  );

  const cancel = useCallback(() => {
    finish('OpenCode connect cancelled.');
  }, [finish]);

  // Standard screen wiring (DESIGN.md): Esc dismisses only at the root
  // list. In sub-steps Esc means back, handled by the step itself, so the
  // panel-level cancel stays gated to `list`. Ctrl-C/D double-press exits.
  // Everything stays off while a text field owns the keyboard so typing
  // never triggers an accidental exit or cancel (the field handles its
  // own Esc-to-back).
  useKeybinding('confirm:no', cancel, {
    context: 'Confirmation',
    isActive: step === 'list' && !keyOrRenameActive,
  });

  const providers = useMemo(discoverProviders, []);

  const openProvider = useCallback(
    (id: string) => {
      setProviderID(id);
      setError(undefined);
      const row = providers.find(p => p.id === id);
      const landing = resolveInitialConnectStep(id, row?.status === 'connected');
      if (landing !== 'manage' && id !== 'opencode') setMethod('key');
      setStep(landing);
    },
    [providers],
  );

  // Back targets, shared by Esc and the left arrow in every sub-step.
  const goBack = useCallback(() => {
    if (step === 'key') {
      setStep(providerID === 'opencode' ? 'method' : 'list');
    } else if (step === 'oauth' || step === 'method' || step === 'manage') {
      setStep(step === 'oauth' ? 'method' : 'list');
    }
  }, [providerID, step]);

  // Left arrow means back in non-text sub-steps. In text steps (key prompt,
  // rename field, provider search) it stays cursor movement, and at the
  // root list there is nowhere to go back to. OAuthStep owns its own left
  // arrow because back there must also abort the device-auth attempt.
  useInput(
    (_input, key, event) => {
      if (!key.leftArrow || keyOrRenameActive) return;
      if (step === 'method' || step === 'manage') {
        event.stopImmediatePropagation();
        goBack();
      }
    },
    { isActive: step === 'method' || step === 'manage' },
  );

  // Human name for titles and hints (never the raw provider ID).
  const providerName =
    providers.find(p => p.id === providerID)?.name ??
    resolveProviderDefinition(providerID).name ??
    providerID;

  const content = (
    <Box flexDirection="column">
      {step === 'list' && (
        <ProviderList
          providers={providers}
          onSelect={openProvider}
          onCancel={cancel}
          onTextActiveChange={setTextActive}
          exitPending={exitState.pending}
          exitKeyName={exitState.keyName}
        />
      )}
      {step === 'manage' && (
        <ManageStep
          providerID={providerID}
          providerName={providerName}
          onAdd={() => {
            setMethod(providerID === 'opencode' ? 'oauth' : 'key');
            setStep(providerID === 'opencode' ? 'method' : 'key');
          }}
          onDisconnected={() => setStep('list')}
          onBack={() => setStep('list')}
          onTextActiveChange={setTextActive}
        />
      )}
      {step === 'method' && (
        <MethodStep
          providerID={providerID}
          providerName={providerName}
          onSelect={next => {
            setMethod(next);
            setError(undefined);
            // OpenCode asks method fields (hidden server default) then
            // runs the method. Vapecode's only extra fields are the
            // OAuth target/browser choice, asked inline in OAuthStep's
            // predecessor; go straight to the method prompt.
            setStep(next === 'oauth' ? 'oauth' : 'key');
          }}
          onBack={goBack}
        />
      )}
      {step === 'key' && (
        <KeyPromptStep
          providerID={providerID}
          providerName={providerName}
          envHint={providers.find(p => p.id === providerID)?.envHint ?? ''}
          onSaved={() => {
            setStep('done');
            finish(
              providerID === 'opencode'
                ? 'OpenCode API key saved. Paid models unlock when the key has access.'
                : `API key saved for ${providerID}. It is read from your config on the next request.`,
            );
          }}
          onError={setError}
          onBack={goBack}
        />
      )}
      {step === 'oauth' && (
        <OAuthStep
          target={oauthTarget}
          skipBrowser={oauthSkipBrowser}
          onSuccess={identity => {
            setStep('done');
            finish(
              `Connected to OpenCode as ${identity}. Free models via your account now use the OAuth token; anonymous free models keep working without sign-in.`,
            );
          }}
          onError={message => {
            setError(message);
            finish(`OpenCode connect failed: ${message}`);
          }}
          onBack={goBack}
        />
      )}
      {step === 'done' && <Text color="success">Done.</Text>}
      {error && step !== 'oauth' ? (
        <Box marginTop={1}>
          <Text color="error">{error}</Text>
        </Box>
      ) : null}
      {step !== 'list' ? (
        <Box paddingLeft={2} marginTop={1}>
          <Text dimColor>
            <Byline>
              {exitState.pending ? (
                <Text>Press {exitState.keyName} again to exit</Text>
              ) : (
                <>
                  <KeyboardShortcutHint shortcut="←" action="back" />
                  <KeyboardShortcutHint shortcut="Esc" action="back" />
                </>
              )}
              {!exitState.pending && <KeyboardShortcutHint shortcut="Ctrl-C" action="exit" />}
            </Byline>
          </Text>
        </Box>
      ) : null}
    </Box>
  );

  if (hideBorder) return content;
  return <Pane color="permission">{content}</Pane>;
}

function PanelTitle({ title, subtitle }: { title: string; subtitle?: string }): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Text bold color="permission">
        {title}
      </Text>
      {subtitle ? <Text dimColor>{subtitle}</Text> : null}
    </Box>
  );
}

function SectionHeading({ children }: { children: string }): React.ReactNode {
  return (
    <Box marginTop={1}>
      <Text bold>{children}</Text>
    </Box>
  );
}

const PROVIDER_LIST_MAX_VISIBLE = 8;

function ProviderList({
  providers,
  onSelect,
  onCancel,
  onTextActiveChange,
  exitPending,
  exitKeyName,
}: {
  providers: ProviderRow[];
  onSelect: (id: string) => void;
  onCancel: () => void;
  onTextActiveChange?: (active: boolean) => void;
  exitPending?: boolean;
  exitKeyName?: string;
}): React.ReactNode {
  // One list with its own pointer and keyboard navigation (windowed to
  // PROVIDER_LIST_MAX_VISIBLE rows). Search filters live and stays
  // selectable: arrows move the pointer, Enter opens the focused match, and
  // Esc leaves search with the query cleared. Rows use a fixed-width status
  // column so statuses align across providers of different name lengths.
  // Env var names stay out of the list; they appear only in the key prompt.
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const needle = query.trim().toLowerCase();
  const visible = providers.filter(
    provider =>
      !needle ||
      provider.name.toLowerCase().includes(needle) ||
      provider.id.toLowerCase().includes(needle),
  );
  const focusedVisible = Math.min(focusedIndex, Math.max(0, visible.length - 1));
  const viewStart = Math.max(
    0,
    focusedVisible - PROVIDER_LIST_MAX_VISIBLE + 1,
  );
  const shown = visible.slice(viewStart, viewStart + PROVIDER_LIST_MAX_VISIBLE);
  const hiddenAbove = viewStart;
  const hiddenBelow = Math.max(0, visible.length - viewStart - shown.length);

  useEffect(() => {
    onTextActiveChange?.(searching);
  }, [searching, onTextActiveChange]);

  useEffect(() => {
    setFocusedIndex(0);
  }, [needle]);

  const openProvider = useCallback(
    (provider: ProviderRow | undefined) => {
      if (!provider) return;
      setSearching(false);
      setQuery('');
      setFocusedIndex(0);
      onSelect(provider.id);
    },
    [onSelect],
  );

  useInput(
    (input, key, event) => {
      if (key.escape) {
        event.stopImmediatePropagation();
        if (searching) {
          setSearching(false);
          setQuery('');
        } else {
          onCancel();
        }
        return;
      }
      if (!searching && input === '/' && !key.ctrl && !key.meta) {
        event.stopImmediatePropagation();
        setSearching(true);
        return;
      }
      if (key.upArrow || (!searching && input === 'k')) {
        event.stopImmediatePropagation();
        setFocusedIndex(i => Math.max(0, (Math.min(i, visible.length - 1) || 0) - 1));
        return;
      }
      if (key.downArrow || (!searching && input === 'j')) {
        event.stopImmediatePropagation();
        setFocusedIndex(i =>
          Math.min(Math.max(0, visible.length - 1), i + 1),
        );
        return;
      }
      if (key.return) {
        event.stopImmediatePropagation();
        openProvider(visible[focusedVisible]);
      }
    },
    { isActive: true },
  );

  return (
    <Box flexDirection="column">
      <PanelTitle title="Connect a provider" subtitle="Sign in, or paste an API key." />
      {searching ? (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>Search providers (type to filter · Enter to select · Esc to clear)</Text>
          <SearchLine value={query} onChange={setQuery} />
        </Box>
      ) : null}
      {visible.length === 0 ? (
        <Text dimColor>No matching providers.</Text>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {hiddenAbove > 0 ? (
            <Text dimColor>  ↑ {hiddenAbove} more</Text>
          ) : null}
          {shown.map((provider, index) => {
            const actualIndex = viewStart + index;
            const focused = actualIndex === focusedVisible;
            return (
              <Text key={provider.id} wrap="truncate-end">
                <Text color={focused ? 'suggestion' : undefined}>
                  {focused ? '❯ ' : '  '}
                </Text>
                <Text bold color={focused ? 'suggestion' : undefined}>
                  {provider.name.padEnd(16)}
                </Text>
                <Text
                  color={provider.status === 'connected' ? 'success' : undefined}
                  dimColor={provider.status !== 'connected'}
                >
                  {provider.statusLabel.padEnd(STATUS_COLUMN_WIDTH)}
                </Text>
                <Text dimColor>{provider.detail ?? ''}</Text>
              </Text>
            );
          })}
          {hiddenBelow > 0 ? (
            <Text dimColor>  ↓ {hiddenBelow} more</Text>
          ) : null}
        </Box>
      )}
      <Box paddingLeft={2} marginTop={1}>
        <Text dimColor>
          {exitPending ? (
            <>Press {exitKeyName ?? 'Ctrl-C'} again to exit</>
          ) : searching ? (
            <Byline>
              <KeyboardShortcutHint shortcut="↑/↓" action="navigate" />
              <KeyboardShortcutHint shortcut="Enter" action="select" />
              <KeyboardShortcutHint shortcut="Esc" action="clear search" />
            </Byline>
          ) : (
            <Byline>
              <KeyboardShortcutHint shortcut="↑/↓" action="navigate" />
              <KeyboardShortcutHint shortcut="Enter" action="select" />
              <KeyboardShortcutHint shortcut="/" action="search" />
              <KeyboardShortcutHint shortcut="Esc" action="cancel" />
              <KeyboardShortcutHint shortcut="Ctrl-C" action="exit" />
            </Byline>
          )}
        </Text>
      </Box>
    </Box>
  );
}

function SearchLine({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}): React.ReactNode {
  const terminalSize = useTerminalSize();
  const [cursorOffset, setCursorOffset] = useState(value.length);
  return (
    <TextInput
      value={value}
      onChange={onChange}
      focus={true}
      multiline={false}
      placeholder="Type to filter providers…"
      columns={Math.max(20, terminalSize.columns - 12)}
      cursorOffset={cursorOffset}
      onChangeCursorOffset={setCursorOffset}
      showCursor={true}
    />
  );
}

function ManageStep({
  providerID,
  providerName,
  onAdd,
  onDisconnected,
  onBack,
  onTextActiveChange,
}: {
  providerID: string;
  providerName: string;
  onAdd: () => void;
  onDisconnected: () => void;
  onBack: () => void;
  onTextActiveChange?: (active: boolean) => void;
}): React.ReactNode {
  const terminalSize = useTerminalSize();
  const [bucketsVersion, setBucketsVersion] = useState(0);
  const [selected, setSelected] = useState(0);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);

  // Unified bucket view for every provider: explicit bucket-file
  // entries, plus virtual migration buckets (opencode /connect
  // accounts, implicit opencode.json key) until the user mutates the
  // provider once. `openhop` never reaches here (not listed).
  void bucketsVersion;
  const views = listProviderBucketViews(providerID);
  const buckets = views.map(v => v.bucket);
  const current = views[Math.min(selected, Math.max(0, views.length - 1))];
  const maxRotations = getBucketMaxRotations();
  const autoRotate = isBucketAutoRotateEnabled();
  // Last-request peak streak from the rotation engine (reset to 0 on
  // the next request and on any 2xx).
  const errorStreak = getProviderRotationStateForUi(providerID).errorStreak;

  const refreshBuckets = useCallback(() => {
    setBucketsVersion(v => v + 1);
    setArmed(false);
    setRenaming(false);
  }, []);

  useEffect(() => {
    onTextActiveChange?.(renaming);
  }, [renaming, onTextActiveChange]);

  // Keep opencode auth-error health in sync with the connect store:
  // an account removed there (disconnect / dead-token cleanup) must
  // not linger as a rotatable bucket.
  useEffect(() => {
    if (providerID !== 'opencode') return;
    const accountIds = new Set(listOpenCodeConnectAccounts().map(a => a.id));
    if (accountIds.size === 0) return;
    for (const bucket of buckets) {
      if (bucket.kind === 'oauth' && !accountIds.has(bucket.id)) {
        const health = getBucketHealth(bucket.id);
        if (health.status !== 'auth-error') {
          health.status = 'auth-error';
          health.lastErrorMessage = 'account removed';
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerID]);

  useInput(
    (input, key, event) => {
      if (busy) return;
      if (key.escape) {
        if (renaming) {
          setRenaming(false);
          return;
        }
        event.stopImmediatePropagation();
        onBack();
        return;
      }
      if (renaming) return; // TextInput owns the keyboard.
      if (key.upArrow) {
        setSelected(s => Math.max(0, s - 1));
        setArmed(false);
        return;
      }
      if (key.downArrow) {
        setSelected(s => Math.min(Math.max(0, buckets.length - 1), s + 1));
        setArmed(false);
        return;
      }
      if (input.toLowerCase() === 'a') {
        onAdd();
        return;
      }
      if (!current) return;
      const bucket = current.bucket;
      if (input.toLowerCase() === 's' && !current.active) {
        activateBucket(providerID, bucket.id);
        if (providerID === 'opencode' && bucket.kind === 'oauth') {
          activateOpenCodeConnectCredential(bucket.id);
        }
        refreshBuckets();
        return;
      }
      if (input.toLowerCase() === 'r') {
        setRenameDraft(bucket.label);
        setCursorOffset(bucket.label.length);
        setRenaming(true);
        return;
      }
      if (input.toLowerCase() === 'e') {
        setBucketEnabled(providerID, bucket.id, !bucket.enabled);
        refreshBuckets();
        return;
      }
      if (input.toLowerCase() === 'x') {
        clearBucketCooldown(providerID, bucket.id);
        refreshBuckets();
        return;
      }
      if (input.toLowerCase() === 'd') {
        if (!armed) {
          setArmed(true);
          return;
        }
        const target = bucket;
        setBusy(true);
        void (async () => {
          if (providerID === 'opencode' && target.kind === 'oauth') {
            await revokeOpenCodeConnectCredentialById(target.id).catch(() => undefined);
          }
          removeBucket(providerID, target.id);
          setBusy(false);
          const fresh = listProviderBuckets(providerID);
          refreshBuckets();
          setSelected(s => Math.min(s, Math.max(0, fresh.length - 1)));
          if (fresh.length === 0) onDisconnected();
        })();
      }
    },
    { isActive: !busy && !renaming },
  );

  const activeView = views.find(v => v.active);
  const headerLabel = activeView
    ? `${activeView.bucket.label} active`
    : views.length > 0
      ? 'no active bucket'
      : 'no buckets yet';

  if (renaming && current) {
    return (
      <Box flexDirection="column">
        <PanelTitle title="Manage buckets" subtitle={`${providerName}: rename bucket`} />
        <SectionHeading>Bucket label</SectionHeading>
        <TextInput
          value={renameDraft}
          onChange={setRenameDraft}
          onSubmit={() => {
            const label = renameDraft.trim();
            if (label) {
              renameBucket(providerID, current.bucket.id, label);
              if (providerID === 'opencode' && current.bucket.kind === 'oauth') {
                updateOpenCodeConnectCredential(current.bucket.id, { label });
              }
            }
            setRenaming(false);
            refreshBuckets();
          }}
          focus={true}
          multiline={false}
          placeholder={current.bucket.label}
          columns={Math.max(20, 40)}
          cursorOffset={cursorOffset}
          onChangeCursorOffset={setCursorOffset}
          showCursor={true}
        />
        <Text dimColor>Enter to save. Esc cancels.</Text>
      </Box>
    );
  }

  const now = Date.now();
  return (
    <Box flexDirection="column">
      <PanelTitle title="Manage buckets" subtitle={`${providerName} · ${headerLabel}`} />
      <Box marginTop={1}>
        <Text wrap="truncate-end">
          <Text dimColor>{'Auto-rotate:'.padEnd(24)}</Text>
          {autoRotate ? 'on (sticky until error)' : 'off (active bucket only)'}
        </Text>
      </Box>
      <Text wrap="truncate-end">
        <Text dimColor>{'Error streak:'.padEnd(24)}</Text>
        {`${errorStreak} / ${maxRotations}`}
        {errorStreak > 0 ? (
          <>
            {' '}
            <ProgressBar
              ratio={errorStreak / maxRotations}
              width={Math.min(16, Math.max(0, terminalSize.columns - 40))}
              fillColor={errorStreak >= 8 ? 'error' : 'warning'}
              emptyColor="rate_limit_empty"
            />
          </>
        ) : null}
      </Text>
      <SectionHeading>Buckets</SectionHeading>
      {views.length === 0 ? (
        <Text dimColor>No buckets yet — press a to add one.</Text>
      ) : (
        views.map((view, index) => {
          const { bucket, health, active } = view;
          const selectedRow = index === selected;
          let dotColor: 'success' | 'suggestion' | 'warning' | 'error' | undefined;
          let statusLabel: string;
          let statusColor: 'success' | 'warning' | 'error' | undefined;
          let statusDim = false;
          if (!bucket.enabled) {
            statusLabel = 'disabled';
            statusDim = true;
          } else if (health.status === 'auth-error') {
            dotColor = 'error';
            statusLabel = 'auth failed';
            statusColor = 'error';
          } else if (
            health.status === 'cooldown' &&
            health.cooldownUntil !== undefined &&
            health.cooldownUntil > now
          ) {
            dotColor = 'warning';
            const remaining = formatDuration(health.cooldownUntil - now, {
              hideTrailingZeros: true,
              mostSignificantOnly: true,
            });
            const resetAt = formatResetTime(Math.floor(health.cooldownUntil / 1000));
            statusLabel = `cooldown (${remaining} left${resetAt ? ` · ${resetAt}` : ''})`;
            statusColor = 'warning';
          } else if (active) {
            dotColor = 'success';
            statusLabel = 'active';
            statusColor = 'success';
          } else {
            dotColor = 'suggestion';
            statusLabel = 'ready';
            statusDim = true;
          }
          const kindLabel = bucket.kind === 'oauth' ? 'OAuth' : 'API key';
          const secretDetail = bucket.last4 ? `···· ${bucket.last4}` : '';
          const oauthDetail =
            bucket.kind === 'oauth' && bucket.oauth
              ? [bucket.oauth.email, bucket.oauth.orgName]
                  .filter(Boolean)
                  .filter(d => d !== bucket.label)
                  .join(' · ')
              : '';
          return (
            <Text key={bucket.id} wrap="truncate-end">
              <Text color={selectedRow ? 'claude' : undefined} dimColor={!selectedRow && !bucket.enabled}>
                {selectedRow ? '❯ ' : '  '}
              </Text>
              <Text color={dotColor} dimColor={!bucket.enabled && dotColor === undefined}>
                ●
              </Text>
              <Text bold={selectedRow || active} dimColor={!selectedRow && !bucket.enabled}>
                {` ${bucket.label}`}
              </Text>
              <Text color={statusColor} dimColor={statusDim}>{`  ${statusLabel}`}</Text>
              <Text dimColor>{`  ${kindLabel}${bucket.last4 ? ` · ${secretDetail}` : ''}${oauthDetail ? ` · ${oauthDetail}` : ''}`}</Text>
            </Text>
          );
        })
      )}
      <Box marginTop={1}>
        <Text dimColor>
          {busy ? (
            'Working…'
          ) : armed ? (
            `Press d again to remove "${current?.bucket.label ?? 'this bucket'}". Esc cancels.`
          ) : views.length > 0 ? (
            <Byline>
              <KeyboardShortcutHint shortcut="↑/↓" action="navigate" />
              <KeyboardShortcutHint shortcut="s" action="set active" />
              <KeyboardShortcutHint shortcut="a" action="add" />
              <KeyboardShortcutHint shortcut="r" action="rename" />
              <KeyboardShortcutHint shortcut="e" action="toggle" />
              <KeyboardShortcutHint shortcut="x" action="clear" />
              <KeyboardShortcutHint shortcut="d" action="remove" />
            </Byline>
          ) : (
            <Byline>
              <KeyboardShortcutHint shortcut="a" action="add" />
            </Byline>
          )}
        </Text>
      </Box>
    </Box>
  );
}

function MethodStep({
  providerID,
  providerName,
  onSelect,
  onBack,
}: {
  providerID: string;
  providerName: string;
  onSelect: (method: Method) => void;
  onBack: () => void;
}): React.ReactNode {
  return (
    <Box flexDirection="column">
      <PanelTitle title={`Connect ${providerName}`} />
      <SectionHeading>How do you want to connect?</SectionHeading>
      <Select
        options={[
          { label: 'OpenCode account (device OAuth)', value: 'oauth' },
          { label: 'API key (service account)', value: 'key' },
        ]}
        onChange={value => onSelect(value as Method)}
        onCancel={onBack}
      />
    </Box>
  );
}

function KeyPromptStep({
  providerID,
  providerName,
  envHint,
  onSaved,
  onError,
  onBack,
}: {
  providerID: string;
  providerName: string;
  envHint: string;
  onSaved: () => void;
  onError: (message: string | undefined) => void;
  onBack: () => void;
}): React.ReactNode {
  const terminalSize = useTerminalSize();
  const [value, setValue] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);
  const [labelDraft, setLabelDraft] = useState('');
  const [labelCursorOffset, setLabelCursorOffset] = useState(0);
  const [warning, setWarning] = useState<string | undefined>(undefined);
  const [step, setStep] = useState<'key' | 'label'>('key');

  useInput(
    (_input, key, event) => {
      if (key.escape) {
        event.stopImmediatePropagation();
        onBack();
      }
    },
    { isActive: true },
  );

  const saveKey = useCallback(
    (rawKey: string, label?: string) => {
      const trimmed = rawKey.trim();
      if (!trimmed) {
        onError('Paste an API key, or press Esc to go back.');
        return;
      }
      try {
        // Buckets are the primary store now; the legacy config writer
        // still mirrors the key so older binaries keep seeing a
        // single-key credential while migrating.
        const saved = addApiKeyBucket(providerID, trimmed, label?.trim() || undefined, {
          activate: true,
        });
        if (saved.duplicate) {
          setWarning(
            `This key is already stored as bucket "${saved.bucket.label}". Saving again keeps one copy.`,
          );
        }
        writeProviderApiKeyToConfig(providerID, trimmed);
        onError(undefined);
        onSaved();
      } catch (caught: any) {
        onError(`Could not save the key: ${caught?.message ?? String(caught)}`);
      }
    },
    [onError, onSaved, providerID],
  );

  const submit = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        onError('Paste an API key, or press Esc to go back.');
        return;
      }
      // Ask for an optional label only when this provider already has
      // buckets; the first key keeps the quiet single-step flow.
      if (listProviderBuckets(providerID).length > 0) {
        setStep('label');
        return;
      }
      saveKey(trimmed);
    },
    [onError, providerID, saveKey],
  );

  if (step === 'label') {
    return (
      <Box flexDirection="column">
        <PanelTitle
          title={`API key for ${providerName}`}
          subtitle="Stored as a provider bucket. The env var also works and wins."
        />
        <SectionHeading>Bucket label (optional)</SectionHeading>
        <Text dimColor>
          Enter to save with this label, or Esc to go back.
        </Text>
        <TextInput
          value={labelDraft}
          onChange={setLabelDraft}
          onSubmit={() => saveKey(value, labelDraft)}
          focus={true}
          multiline={false}
          placeholder={value ? `bucket ···· ${value.slice(-4)}` : 'bucket-1'}
          columns={Math.max(20, terminalSize.columns - 12)}
          cursorOffset={labelCursorOffset}
          onChangeCursorOffset={setLabelCursorOffset}
          showCursor={true}
        />
        {warning ? <Text color="warning">{warning}</Text> : null}
        <Box marginTop={1}>
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="save" />
              <KeyboardShortcutHint shortcut="Esc" action="back" />
            </Byline>
          </Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <PanelTitle
        title={`API key for ${providerName}`}
        subtitle="Stored as a provider bucket. The env var also works and wins."
      />
      <SectionHeading>Key</SectionHeading>
      <Text dimColor>
        Env var <Text bold>{envHint}</Text> is honored first. Paste is taken whole, shown masked.
      </Text>
      <TextInput
        value={value}
        onChange={next => {
          setValue(next);
          onError(undefined);
        }}
        onSubmit={submit}
        onPaste={text => {
          setValue(text);
          setCursorOffset(text.length);
          onError(undefined);
        }}
        focus={true}
        multiline={false}
        mask="*"
        placeholder={envHint}
        columns={Math.max(20, terminalSize.columns - 12)}
        cursorOffset={cursorOffset}
        onChangeCursorOffset={setCursorOffset}
        showCursor={true}
      />
      <Box marginTop={1}>
        <Text dimColor>
          <Byline>
            <KeyboardShortcutHint shortcut="Enter" action="save" />
            <KeyboardShortcutHint shortcut="Esc" action="back" />
          </Byline>
        </Text>
      </Box>
    </Box>
  );
}

function OAuthStep({
  target,
  skipBrowser,
  onSuccess,
  onError,
  onBack,
}: {
  target: OpenCodeConnectTarget;
  skipBrowser: boolean;
  onSuccess: (identity: string) => void;
  onError: (message: string) => void;
  onBack: () => void;
}): React.ReactNode {
  const { state, cancel } = useOpenCodeDeviceAuth({ skipBrowser, target, enabled: true });
  const handedOff = useRef(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (handedOff.current) return;
    if (state.status === 'success') {
      handedOff.current = true;
      onSuccess(state.identity);
    } else if (state.status === 'error') {
      handedOff.current = true;
      onError(state.error);
    }
  }, [onError, onSuccess, state]);

  useInput(
    (input, key, event) => {
      if (key.escape || key.leftArrow || (key.ctrl && input.toLowerCase() === 'c')) {
        // Back from OAuth aborts the attempt and returns to the method
        // step; it does not close the panel. Stop propagation so the
        // panel-level exit handlers do not also see this key.
        event.stopImmediatePropagation();
        cancel();
        onBack();
        return;
      }
      if (state.status !== 'waiting') return;
      const lower = input.toLowerCase();
      if (lower === 'c') {
        const text = state.session.userCode || state.session.verificationUrl;
        void setClipboard(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000).unref?.();
        });
      } else if (lower === 'o' || key.return) {
        // Browser opening is handled by the hook on start; Enter re-opens
        // via the same service entry used there.
        void import('../../services/provider/connect.js').then(mod =>
          mod.openBrowser(state.session.verificationUrl),
        );
      }
    },
    { isActive: true },
  );

  if (state.status === 'starting') {
    return (
      <Box flexDirection="column">
        <PanelTitle title="Sign in to OpenCode" />
        <LoadingState message="Starting OpenCode sign-in…" />
      </Box>
    );
  }
  if (state.status === 'error') {
    return (
      <Box flexDirection="column">
        <PanelTitle title="Sign in to OpenCode" />
        <Text color="error">OpenCode connect failed: {state.error}</Text>
      </Box>
    );
  }
  if (state.status === 'success') {
    return (
      <Box flexDirection="column">
        <PanelTitle title="Sign in to OpenCode" />
        <Text color="success">Connected to OpenCode as {state.identity}.</Text>
      </Box>
    );
  }

  const { session } = state;
  const remainingMs = session.expiresAt - Date.now();
  const countdown =
    remainingMs > 0 ? ` (expires in ${Math.max(1, Math.ceil(remainingMs / 60000))}m)` : '';

  return (
    <Box flexDirection="column">
      <PanelTitle title="Sign in to OpenCode" subtitle={`Target: ${target}`} />
      <SectionHeading>Authorize in your browser</SectionHeading>
      <Text>Open this URL:</Text>
      <Link url={session.verificationUrl}>
        <Text color="suggestion">{session.verificationUrl}</Text>
      </Link>
      <Text>
        Enter code: <Text bold>{session.userCode}</Text>
        <Text dimColor>{countdown}</Text>
      </Text>
      <Text dimColor>
        <Byline>
          <KeyboardShortcutHint shortcut="c" action="copy code" />
          <KeyboardShortcutHint shortcut="o" action="open browser" />
          <KeyboardShortcutHint shortcut="Esc" action="back" />
        </Byline>
        {copied ? ' · Copied.' : ''}
      </Text>
    </Box>
  );
}
