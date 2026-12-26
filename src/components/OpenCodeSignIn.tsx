import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Link, Text, useInput } from '../ink.js';
import { setClipboard } from '../ink/termio/osc.js';
import {
  openBrowser,
  pollOpenCodeDeviceAuth,
  startOpenCodeDeviceAuth,
  type OpenCodeConnectTarget,
  type OpenCodeDeviceSession,
} from '../services/provider/connect.js';
import { refreshOpenCodePlanStatus } from '../services/provider/plan.js';
import { Select } from './CustomSelect/select.js';
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js';
import { Spinner } from './Spinner.js';

export type OpenCodeDeviceAuthOptions = {
  skipBrowser?: boolean;
  target?: OpenCodeConnectTarget;
  /**
   * When false, the flow does not start yet: no device code is requested
   * and state stays at 'starting'. Panels that collect form answers
   * (target, options) before the flow begins mount the oauth step only
   * after submit; this gate lets the hook be mounted first without
   * firing early. Defaults to true (legacy behavior).
   */
  enabled?: boolean;
};

export type OpenCodeDeviceAuthState =
  | { status: 'starting' }
  | { status: 'waiting'; session: OpenCodeDeviceSession }
  | { status: 'success'; identity: string }
  | { status: 'error'; error: string };

/**
 * Drive the OpenCode device OAuth flow: request a device code, optionally
 * open the verification URL in the browser, then poll until the user
 * authorizes. Aborts any in-flight requests on unmount or retry.
 */
export function useOpenCodeDeviceAuth(options: OpenCodeDeviceAuthOptions = {}): {
  state: OpenCodeDeviceAuthState;
  retry: () => void;
  cancel: () => void;
} {
  const skipBrowser = options.skipBrowser ?? false;
  const target: OpenCodeConnectTarget = options.target ?? 'console';
  const enabled = options.enabled ?? true;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<OpenCodeDeviceAuthState>({ status: 'starting' });
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    let active = true;
    setState({ status: 'starting' });

    void (async () => {
      try {
        const session = await startOpenCodeDeviceAuth(target, {
          signal: controller.signal,
        });
        if (!active) return;
        setState({ status: 'waiting', session });
        if (!skipBrowser && session.canOpenBrowser !== false) {
          openBrowser(session.verificationUrl);
        }
        const credential = await pollOpenCodeDeviceAuth(session, {
          signal: controller.signal,
        });
        if (!active) return;
        try {
          await refreshOpenCodePlanStatus(controller.signal ? { signal: controller.signal } : {});
        } catch {
          // Fail closed; the next request/startup will retry plan detection.
        }
        if (!active) return;
        const identity = credential.email
          ? `${credential.email}${credential.orgName ? ` (${credential.orgName})` : ''}`
          : credential.orgName || credential.accountID || 'OpenCode account';
        setState({ status: 'success', identity });
      } catch (caught: any) {
        if (!active) return;
        if (caught?.name === 'AbortError' || controller.signal.aborted) return;
        setState({ status: 'error', error: caught?.message ?? String(caught) });
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [attempt, skipBrowser, target, enabled]);

  const retry = useCallback(() => setAttempt(n => n + 1), []);
  const cancel = useCallback(() => {
    controllerRef.current?.abort();
  }, []);

  return { state, retry, cancel };
}

export type OpenCodeSignInResult = {
  ok: boolean;
  identity?: string;
  error?: string;
};

type OpenCodeSignInProps = {
  onDone: (result: OpenCodeSignInResult) => void;
  skipBrowser?: boolean;
  target?: OpenCodeConnectTarget;
  /**
   * When true, render the compact panel variant (same hook, same
   * keyboard contract, borderless) instead of the onboarding layout.
   * The panel's OAuth step owns its own keyboard handling, so this
   * component's useInput stays inactive in that mode.
   */
  panelVariant?: boolean;
};

/**
 * Optional OpenCode sign-in step. Shows the device verification URL and code,
 * handles browser copy with `c`, retries on failure, and reports success only
 * after the credential and plan status have been refreshed. Esc/Ctrl-C cancels
 * sign-in so callers can continue without an account.
 */
export function OpenCodeSignIn({
  onDone,
  skipBrowser = false,
  target = 'console',
  panelVariant = false,
}: OpenCodeSignInProps): React.ReactNode {
  if (panelVariant) {
    return (
      <OpenCodeSignInPanel
        onDone={onDone}
        skipBrowser={skipBrowser}
        target={target}
      />
    );
  }
  const { state, retry, cancel } = useOpenCodeDeviceAuth({ skipBrowser, target });
  const [urlCopied, setUrlCopied] = useState(false);
  const completedRef = useRef(false);
  const onDoneRef = useRef(onDone);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  onDoneRef.current = onDone;

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (state.status !== 'success' || completedRef.current) return;
    completedRef.current = true;
    const timer = setTimeout(() => {
      onDoneRef.current({ ok: true, identity: state.identity });
    }, 600);
    return () => clearTimeout(timer);
  }, [state]);

  const reportFailure = useCallback((error: string) => {
    if (completedRef.current) return;
    completedRef.current = true;
    onDoneRef.current({ ok: false, error });
  }, []);

  const cancelSignIn = useCallback(() => {
    if (completedRef.current) return;
    cancel();
    reportFailure('OpenCode sign-in cancelled.');
  }, [cancel, reportFailure]);

  const copyUrl = useCallback((url: string) => {
    void setClipboard(url).then(raw => {
      if (raw) process.stdout.write(raw);
      setUrlCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setUrlCopied(false), 2000);
    });
  }, []);

  useInput((input, key, event) => {
    if (state.status === 'waiting' && (input === 'c' || input === 'C') && !key.ctrl && !key.meta) {
      event.stopImmediatePropagation();
      copyUrl(state.session.verificationUrl);
      return;
    }
    if (key.escape || (key.ctrl && input === 'c')) {
      if (completedRef.current) return;
      event.stopImmediatePropagation();
      cancelSignIn();
    }
  });

  if (state.status === 'error') {
    const message = state.error;
    return (
      <Box flexDirection="column" gap={1} paddingLeft={1}>
        <Text bold>Sign in to OpenCode</Text>
        <Text color="error">OpenCode sign-in failed: {message}</Text>
        <Select
          options={[
            { label: 'Retry sign-in', value: 'retry' },
            { label: 'Exit', value: 'exit' },
          ]}
          onChange={value => {
            if (value === 'retry') {
              retry();
            } else {
              reportFailure(message);
            }
          }}
          onCancel={() => reportFailure(message)}
        />
      </Box>
    );
  }

  if (state.status === 'starting') {
    return (
      <Box flexDirection="column" gap={1} paddingLeft={1}>
        <Box flexDirection="column">
          <Text bold>Sign in to OpenCode</Text>
          <Text dimColor>
            Sign in once: free models via your account (OpenHop rotation still applies), plus paid and $0 models on a paid plan. Skipping keeps the anonymous free lane while it lasts.
          </Text>
        </Box>
        <Box flexDirection="row" gap={1}>
          <Spinner />
          <Text>Starting OpenCode sign-in…</Text>
        </Box>
      </Box>
    );
  }

  if (state.status === 'success') {
    return (
      <Box flexDirection="column" gap={1} paddingLeft={1}>
        <Text bold>Sign in to OpenCode</Text>
        <Text color="success">Signed in. Paid and $0 models unlocked.</Text>
        {state.identity ? <Text dimColor>Signed in as {state.identity}</Text> : null}
      </Box>
    );
  }

  const { session } = state;
  return (
    <Box flexDirection="column" gap={1} paddingLeft={1}>
      <Box flexDirection="column">
        <Text bold>Sign in to OpenCode</Text>
        <Text dimColor>
          Sign in once: free models via your account (OpenHop rotation still applies), plus paid and $0 models on a paid plan. Skipping keeps the anonymous free lane while it lasts.
        </Text>
      </Box>
      <Box flexDirection="column">
        <Text>Open this URL in your browser:</Text>
        <Link url={session.verificationUrl}>
          <Text color="suggestion">{session.verificationUrl}</Text>
        </Link>
        <Text>
          Enter code: <Text bold>{session.userCode}</Text>
        </Text>
      </Box>
      <Box flexDirection="row" gap={1}>
        <Spinner />
        <Text>Waiting for authorization…</Text>
        {urlCopied ? (
          <Text color="success">(Copied)</Text>
        ) : (
          <Text dimColor>
            <KeyboardShortcutHint shortcut="c" action="copy URL" parens />
          </Text>
        )}
      </Box>
      <Text dimColor>Esc or Ctrl-C to skip sign-in</Text>
    </Box>
  );
}

/**
 * Compact panel variant of the sign-in step, used when the panel shell
 * hosts it (see ConnectPanel oauthOnly). Delegates rendering and the
 * device flow to ConnectPanel, translating its text result back into
 * the onboarding contract: success text containing the identity maps
 * to ok:true, cancellation/failure text maps to ok:false, so the
 * "skip always continues" semantics in Onboarding are preserved.
 */
function OpenCodeSignInPanel({
  onDone,
  skipBrowser,
  target,
}: Required<Pick<OpenCodeSignInProps, 'onDone'>> & {
  skipBrowser: boolean;
  target: OpenCodeConnectTarget;
}): React.ReactNode {
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const finishedRef = useRef(false);

  const handlePanelDone = useCallback(
    (result?: string) => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      const text = result ?? '';
      if (text.startsWith('Connected to OpenCode as ')) {
        const identity = text.slice('Connected to OpenCode as '.length).split('.')[0];
        doneRef.current({ ok: true, identity });
        return;
      }
      doneRef.current({ ok: false, error: text || 'OpenCode sign-in cancelled.' });
    },
    [],
  );

  const ConnectPanelModule = require('./connect/ConnectPanel.js') as typeof import('./connect/ConnectPanel.js');
  const { ConnectPanel } = ConnectPanelModule;

  return (
    <ConnectPanel
      onDone={handlePanelDone}
      target={target}
      skipBrowser={skipBrowser}
      oauthOnly={true}
      hideBorder={true}
    />
  );
}
