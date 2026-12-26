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
import { mkdirSync, readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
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
  getOpenCodeConnectStatus,
  readOpenCodeConnectCredential,
  revokeOpenCodeConnectCredential,
  clearAllOpenCodeStoredCredentials,
  type OpenCodeConnectTarget,
} from '../../services/provider/connect.js';
import { useOpenCodeDeviceAuth } from '../OpenCodeSignIn.js';
import { resolveProviderDefinition } from '../../services/provider/registry.js';
import {
  getOpenCodeConfigDir,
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
};

type Step = 'list' | 'manage' | 'method' | 'form' | 'key' | 'oauth' | 'done';
type Method = 'oauth' | 'key';

type ProviderRow = {
  id: string;
  name: string;
  status: 'connected' | 'signin' | 'env-only';
  detail?: string;
  hasOAuth: boolean;
  envHint: string;
};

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
] as const;

function discoverProviders(): ProviderRow[] {
  const rows: ProviderRow[] = [];
  const connectStatus = getOpenCodeConnectStatus();
  const config = loadOpenCodeConfig();

  rows.push({
    id: 'opencode',
    name: 'OpenCode',
    status: connectStatus.connected ? 'connected' : 'signin',
    detail: connectStatus.connected
      ? [connectStatus.email, connectStatus.orgName].filter(Boolean).join(' · ') || 'account connected'
      : 'Console, Zen, and Go share one sign-in',
    hasOAuth: true,
    envHint: 'OPENCODE_API_KEY',
  });

  for (const id of BYOK_PROVIDERS) {
    const definition = resolveProviderDefinition(id);
    const connected = hasOpenCodeModelAccessSync({
      providerID: id,
      provider: config.providers[id],
    });
    rows.push({
      id,
      name: definition.name,
      status: connected ? 'connected' : 'env-only',
      detail: connected ? 'credential found' : definition.auth.env[0] ?? `${id.toUpperCase()}_API_KEY`,
      hasOAuth: false,
      envHint: definition.auth.env[0] ?? `${id.toUpperCase()}_API_KEY`,
    });
  }
  return rows;
}

/**
 * Persist a BYOK API key into the trusted user config
 * (providers.<id>.options.apiKey), the exact field
 * getConfiguredProviderApiKey reads. Read-merge-write, atomic via temp
 * file + rename, never touches project-discovered config.
 */
export function writeProviderApiKeyToConfig(providerID: string, apiKey: string): string {
  const dir = getOpenCodeConfigDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'opencode.json');
  let root: Record<string, any> = {};
  if (existsSync(path)) {
    try {
      root = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    } catch {
      root = {};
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
  writeFileSync(tmp, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return path;
}

export function ConnectPanel({
  onDone,
  target = 'console',
  skipBrowser = false,
  oauthOnly = false,
  hideBorder = false,
}: ConnectPanelProps): React.ReactNode {
  const [step, setStep] = useState<Step>(oauthOnly ? 'oauth' : 'list');
  const [providerID, setProviderID] = useState<string>('opencode');
  const [method, setMethod] = useState<Method>('oauth');
  const [oauthTarget, setOauthTarget] = useState<OpenCodeConnectTarget>(target);
  const [oauthSkipBrowser, setOauthSkipBrowser] = useState<boolean>(skipBrowser);
  const [error, setError] = useState<string | undefined>(undefined);
  const finished = useRef(false);

  const exitState = useExitOnCtrlCDWithKeybindings();
  const isTextStep = step === 'key';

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

  // Standard screen wiring (DESIGN.md): Esc closes, Ctrl-C/D double-press
  // exits. Deactivated while the masked key field owns the keyboard so
  // typing a key never triggers an accidental exit (KeyPromptStep handles
  // its own Esc-to-back).
  useKeybinding('confirm:no', cancel, { context: 'Confirmation', isActive: !isTextStep });

  const providers = useMemo(discoverProviders, []);

  const openProvider = useCallback(
    (id: string) => {
      setProviderID(id);
      setError(undefined);
      const row = providers.find(p => p.id === id);
      const alreadyConnected = row?.status === 'connected';
      if (alreadyConnected) {
        setStep('manage');
      } else if (id === 'opencode') {
        setStep('method');
      } else {
        setMethod('key');
        setStep('key');
      }
    },
    [providers],
  );

  const content = (
    <Box flexDirection="column" gap={1}>
      {step === 'list' && (
        <ProviderList providers={providers} onSelect={openProvider} onCancel={cancel} />
      )}
      {step === 'manage' && (
        <ManageStep
          providerID={providerID}
          onAdd={() => {
            setMethod(providerID === 'opencode' ? 'oauth' : 'key');
            setStep(providerID === 'opencode' ? 'method' : 'key');
          }}
          onDisconnected={() => setStep('list')}
          onBack={() => setStep('list')}
        />
      )}
      {step === 'method' && (
        <MethodStep
          providerID={providerID}
          onSelect={next => {
            setMethod(next);
            setError(undefined);
            // OpenCode asks method fields (hidden server default) then
            // runs the method. Vapecode's only extra fields are the
            // OAuth target/browser choice, asked inline in OAuthStep's
            // predecessor; go straight to the method prompt.
            setStep(next === 'oauth' ? 'oauth' : 'key');
          }}
          onBack={() => setStep('list')}
        />
      )}
      {step === 'key' && (
        <KeyPromptStep
          providerID={providerID}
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
          onBack={() => setStep(providerID === 'opencode' ? 'method' : 'list')}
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
          onCancel={cancel}
        />
      )}
      {step === 'done' && <Text color="success">Done.</Text>}
      {error && step !== 'oauth' ? (
        <Box marginTop={1}>
          <Text color="error">{error}</Text>
        </Box>
      ) : null}
      <Box paddingLeft={2} marginTop={1}>
        <Text dimColor>
          <Byline>
            {exitState.pending ? (
              <Text>Press {exitState.keyName} again to exit</Text>
            ) : (
              <>
                <KeyboardShortcutHint shortcut="Esc" action="cancel" />
                <KeyboardShortcutHint shortcut="Ctrl-C" action="exit" />
              </>
            )}
          </Byline>
        </Text>
      </Box>
    </Box>
  );

  if (hideBorder) return content;
  return <Pane color="claude">{content}</Pane>;
}

function PanelTitle({ title, subtitle }: { title: string; subtitle?: string }): React.ReactNode {
  return (
    <Box flexDirection="column">
      <Text bold color="claude">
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

function ProviderList({
  providers,
  onSelect,
  onCancel,
}: {
  providers: ProviderRow[];
  onSelect: (id: string) => void;
  onCancel: () => void;
}): React.ReactNode {
  // FuzzyPicker's caller owns filtering: keep the query here and pass a
  // filtered list plus the required onQueryChange callback. The picker
  // renders its own Pane frame internally, so the panel title lives in
  // the picker title and this step adds no second frame.
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const items = providers
    .filter(provider =>
      !needle ||
      provider.name.toLowerCase().includes(needle) ||
      provider.id.toLowerCase().includes(needle),
    )
    .map(provider => ({
      key: provider.id,
      title: provider.name,
      description:
        provider.status === 'connected'
          ? `Connected${provider.detail ? `: ${provider.detail}` : ''}`
          : provider.status === 'signin'
            ? 'Sign in required'
            : `Env only (${provider.envHint})`,
    }));

  return (
    <Box flexDirection="column">
      <PanelTitle title="Connect a provider" subtitle="Sign in, or paste an API key." />
      <FuzzyPicker
        title="Providers"
        placeholder="Search providers…"
        items={items}
        onQueryChange={setQuery}
        getKey={item => item.key}
        renderItem={(item, isFocused) => (
          <Text bold={isFocused}>
            {item.title}
            <Text dimColor>{`  ${item.description}`}</Text>
          </Text>
        )}
        visibleCount={8}
        onSelect={item => onSelect(item.key)}
        onCancel={onCancel}
        emptyMessage="No matching providers."
        matchLabel="providers"
      />
    </Box>
  );
}

function ManageStep({
  providerID,
  onAdd,
  onDisconnected,
  onBack,
}: {
  providerID: string;
  onAdd: () => void;
  onDisconnected: () => void;
  onBack: () => void;
}): React.ReactNode {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);

  useInput(
    (input, key) => {
      if (busy) return;
      if (key.escape) {
        onBack();
        return;
      }
      if (input.toLowerCase() === 'a') {
        onAdd();
        return;
      }
      if (input.toLowerCase() === 'd') {
        if (!armed) {
          setArmed(true);
          return;
        }
        setBusy(true);
        void (async () => {
          if (providerID === 'opencode') {
            await revokeOpenCodeConnectCredential().catch(() => undefined);
            await clearAllOpenCodeStoredCredentials().catch(() => undefined);
          }
          onDisconnected();
        })();
      }
    },
    { isActive: !busy },
  );

  const identity = providerID === 'opencode' ? readOpenCodeConnectCredential() : undefined;
  const label = identity
    ? [identity.email, identity.orgName].filter(Boolean).join(' · ') || 'OpenCode account'
    : 'credential stored';

  return (
    <Box flexDirection="column">
      <PanelTitle title="Manage connection" subtitle={`${providerID}: ${label}`} />
      <SectionHeading>Actions</SectionHeading>
      <Text dimColor>
        {busy
          ? 'Disconnecting…'
          : armed
            ? 'Press d again to disconnect this account. Esc goes back.'
            : 'a add another · d disconnect · Esc back'}
      </Text>
    </Box>
  );
}

function MethodStep({
  providerID,
  onSelect,
  onBack,
}: {
  providerID: string;
  onSelect: (method: Method) => void;
  onBack: () => void;
}): React.ReactNode {
  return (
    <Box flexDirection="column">
      <PanelTitle title={`Connect ${providerID}`} />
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
  envHint,
  onSaved,
  onError,
  onBack,
}: {
  providerID: string;
  envHint: string;
  onSaved: () => void;
  onError: (message: string | undefined) => void;
  onBack: () => void;
}): React.ReactNode {
  const terminalSize = useTerminalSize();
  const [value, setValue] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);

  useInput(
    (_input, key) => {
      if (key.escape) onBack();
    },
    { isActive: true },
  );

  const submit = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        onError('Paste an API key, or press Esc to go back.');
        return;
      }
      try {
        writeProviderApiKeyToConfig(providerID, trimmed);
        onError(undefined);
        onSaved();
      } catch (caught: any) {
        onError(`Could not save the key: ${caught?.message ?? String(caught)}`);
      }
    },
    [onError, onSaved, providerID],
  );

  return (
    <Box flexDirection="column">
      <PanelTitle
        title={`API key for ${providerID}`}
        subtitle="Stored in your config. The env var also works and wins."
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
    </Box>
  );
}

function OAuthStep({
  target,
  skipBrowser,
  onSuccess,
  onError,
  onCancel,
}: {
  target: OpenCodeConnectTarget;
  skipBrowser: boolean;
  onSuccess: (identity: string) => void;
  onError: (message: string) => void;
  onCancel: () => void;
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
    (input, key) => {
      if (key.escape || (key.ctrl && input.toLowerCase() === 'c')) {
        cancel();
        onCancel();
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
      } else if (lower === 'o' || lower === 'enter') {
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
        (c copy code · o open browser · Esc cancel)
        {copied ? ' Copied.' : ''}
      </Text>
    </Box>
  );
}
