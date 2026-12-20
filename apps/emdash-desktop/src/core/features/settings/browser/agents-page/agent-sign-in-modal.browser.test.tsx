import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type {
  AgentConfigList,
  AuthPendingUrl,
  AuthStatusModelState,
} from '@emdash/core/runtimes/agent-config/api';
import { ok } from '@emdash/shared';
import { Dialog } from '@emdash/ui/react/primitives';
import { LiveLogSource } from '@emdash/wire/live';
import { defineContract, WireError } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { agentsContract } from '@core/features/agents/api';
import { AgentSignInModal } from './AgentSignInModal';

const mocks = vi.hoisted(() => ({
  client: vi.fn(),
  confirm: vi.fn(),
  dismissConfirm: vi.fn(),
  complete: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock('@core/features/agents/api/browser/client', () => ({ getAgentsClient: mocks.client }));
vi.mock('@core/features/workbench/api/browser/open-external-link', () => ({
  confirmOpenExternalLink: mocks.confirm,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({
    complete: mocks.complete,
    dismiss: mocks.dismiss,
    isClosing: () => false,
  }),
}));

const first = { id: '1', url: 'https://auth.example.invalid/first' };
const second = { id: '2', url: 'https://auth.example.invalid/second' };
const authenticated: AuthStatusModelState = { status: { kind: 'authenticated' }, login: null };
function signingIn(pendingUrl: AuthPendingUrl | null = null) {
  return {
    status: { kind: 'unauthenticated' },
    login: { methodId: 'cli-login', startedAt: 1, pendingUrl, exit: null },
  } satisfies AuthStatusModelState;
}
const reauth = { ...signingIn(), status: authenticated.status };
function exited(initial: typeof reauth, exitCode: number, signal: string | null = null) {
  return { ...initial, login: { ...initial.login, exit: { exitCode, signal } } };
}
function agents(auth: AuthStatusModelState): AgentConfigList {
  return { codex: { providerId: 'codex', name: 'Codex', auth } };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.confirm.mockReturnValue(mocks.dismissConfirm);
});

/**
 * Like the host, `startLogin` publishes the login record (`initial`) before it resolves; `early`
 * states follow, each on its own macrotask, also before the dialog's reaction can be installed.
 */
async function mount(
  initial: AuthStatusModelState = signingIn(),
  early: Array<AuthStatusModelState | { list: AgentConfigList }> = [],
  loginOutput?: () => LiveLogSource | null
) {
  const observed = vi.fn();
  const list = cell(agents({ status: initial.status, login: null }), {
    onObservedChange: observed,
  });
  const auth = expose(agentsContract.auth, { list }, { lingerMs: 0 });
  const output = new LiveLogSource();
  const contract = defineContract({
    auth: agentsContract.auth,
    loginOutput: agentsContract.loginOutput,
  });
  const wire = createTestWire(
    contract,
    { auth, loginOutput: loginOutput ?? (() => output) },
    { validate: 'full' }
  );
  const sendLoginInput = vi.fn(async () => ok());
  const cancelLogin = vi.fn(async () => ok());
  const markUrlHandled = vi.fn(async () => ok());
  mocks.client.mockResolvedValue({
    ...wire.client,
    startLogin: async () => {
      for (const state of [initial, ...early]) {
        list.set('list' in state ? state.list : agents(state));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return ok();
    },
    resizeLogin: async () => ok(),
    cancelLogin,
    sendLoginInput,
    markUrlHandled,
  });
  onTestFinished(async () => {
    await cleanup();
    await wire.dispose();
    await auth.dispose();
  });
  const view = await render(
    <QueryClientProvider client={new QueryClient()}>
      <Dialog.Root open>
        <AgentSignInModal
          host={LOCAL_HOST_REF}
          providerId="codex"
          methodId="cli-login"
          providerName="Codex"
        />
      </Dialog.Root>
    </QueryClientProvider>
  );
  await expect.element(view.getByText('Starting sign-in terminal...')).not.toBeInTheDocument();
  expect(observed).toHaveBeenCalledWith(true);
  return {
    view,
    cancelLogin,
    sendLoginInput,
    markUrlHandled,
    observed,
    output,
    async publish(state: AuthStatusModelState) {
      list.set(agents(state));
      // The in-process transport delivers on microtasks, before the next paint.
      await new Promise(requestAnimationFrame);
    },
  };
}

it('offers a login URL that arrives after mount', async () => {
  const { publish } = await mount();
  expect(mocks.confirm).not.toHaveBeenCalled();
  await publish(signingIn(first));
  expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(first.url);
});

it('offers a login URL already present at mount', async () => {
  await mount(signingIn(first));
  expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(first.url);
});

it('does not re-offer an acknowledged URL on a repeated snapshot or terminal repaint', async () => {
  const { markUrlHandled, output, publish } = await mount(signingIn(first));
  expect(markUrlHandled).toHaveBeenCalledWith(
    { host: LOCAL_HOST_REF, providerId: 'codex', urlId: first.id },
    expect.anything()
  );
  output.append(`\r${first.url}`);
  await publish(signingIn(first));
  expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(first.url);
  expect(markUrlHandled).toHaveBeenCalledOnce();
});

it('offers a different second URL during the same login', async () => {
  const { publish } = await mount(signingIn(first));
  await publish(signingIn());
  await publish(signingIn(second));
  expect(mocks.confirm.mock.calls).toEqual([[first.url], [second.url]]);
});

it.each([false, true])(
  'completes once on transition to authenticated (exit observed: %s)',
  async (exitObserved) => {
    const { publish, cancelLogin } = await mount();
    if (exitObserved) await publish(exited(signingIn(), 0));
    expect(mocks.complete).not.toHaveBeenCalled();
    await publish(authenticated);
    await publish(authenticated);
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(cancelLogin).not.toHaveBeenCalled();
  }
);

it('keeps sign-in open if the agent was already authenticated', async () => {
  const { publish } = await mount(reauth);
  await publish({ ...signingIn(first), status: authenticated.status });
  expect(mocks.complete).not.toHaveBeenCalled();
  expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(first.url);
});

it('completes a successful re-login once, after the authenticated refresh clears the login', async () => {
  const { publish, cancelLogin } = await mount(reauth);
  expect(mocks.complete).not.toHaveBeenCalled();
  await publish(exited(reauth, 0));
  expect(mocks.complete).not.toHaveBeenCalled();
  await publish(authenticated);
  await publish(authenticated);
  expect(mocks.complete).toHaveBeenCalledOnce();
  expect(cancelLogin).not.toHaveBeenCalled();
});

it.each([
  { initial: reauth, exitCode: 1, signal: null },
  { initial: signingIn(), exitCode: 1, signal: null },
  { initial: reauth, exitCode: 0, signal: 'SIGINT' },
])(
  'does not complete after a failed or interrupted login ($initial.status.kind, $exitCode, $signal)',
  async ({ initial, exitCode, signal }) => {
    const { publish } = await mount(initial);
    await publish(exited(initial, exitCode, signal));
    await publish(authenticated);
    expect(mocks.complete).not.toHaveBeenCalled();
  }
);

it('dismisses an already-authenticated login without completing it', async () => {
  const { view, publish, cancelLogin } = await mount(reauth);
  view.getByText('Close', { exact: true }).element().focus();
  await userEvent.keyboard('{Enter}');
  expect(mocks.dismiss).toHaveBeenCalledOnce();
  await cleanup();
  expect(cancelLogin).toHaveBeenCalledOnce();
  await publish(authenticated);
  expect(mocks.complete).not.toHaveBeenCalled();
});

it('ignores a successful exit from a different login of the same provider', async () => {
  const { publish } = await mount({ ...reauth, login: { ...reauth.login, startedAt: 2 } });
  await publish(exited(reauth, 0));
  await publish(authenticated);
  expect(mocks.complete).not.toHaveBeenCalled();
});

it('releases the subscription on unmount and ignores subsequent login updates', async () => {
  const { cancelLogin, observed, publish } = await mount();
  await cleanup();
  await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith(false));
  expect(cancelLogin).toHaveBeenCalledOnce();
  await publish(signingIn(first));
  await publish(authenticated);
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
});

async function clickClose(view: Awaited<ReturnType<typeof mount>>['view']) {
  view.getByText('Close', { exact: true }).element().focus();
  await userEvent.keyboard('{Enter}');
  expect(mocks.dismiss).toHaveBeenCalledOnce();
}

it('offers no link that arrives after Close, before the binding is disposed', async () => {
  const { view, publish } = await mount();
  await clickClose(view);
  await publish(signingIn(first));
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it('offers no link that arrives after completion', async () => {
  const { publish } = await mount();
  await publish(authenticated);
  expect(mocks.complete).toHaveBeenCalledOnce();
  await publish(signingIn(first));
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it('closes an open link confirmation when sign-in completes', async () => {
  const { publish } = await mount(signingIn(first));
  expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(first.url);
  expect(mocks.dismissConfirm).not.toHaveBeenCalled();
  await publish(authenticated);
  expect(mocks.complete).toHaveBeenCalledOnce();
  expect(mocks.dismissConfirm).toHaveBeenCalledOnce();
  await cleanup();
  expect(mocks.dismissConfirm).toHaveBeenCalledOnce();
});

it('closes an open link confirmation when the user closes sign-in', async () => {
  const { view } = await mount(signingIn(first));
  expect(mocks.dismissConfirm).not.toHaveBeenCalled();
  await clickClose(view);
  expect(mocks.dismissConfirm).toHaveBeenCalledOnce();
});

it('closes an open link confirmation on unmount', async () => {
  await mount(signingIn(first));
  await cleanup();
  expect(mocks.dismissConfirm).toHaveBeenCalledOnce();
});

it.each([signingIn(), reauth])(
  'completes once when its login succeeded before the dialog started watching ($status.kind)',
  async (initial) => {
    const { cancelLogin, publish } = await mount(initial, [exited(initial, 0), authenticated]);
    await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalledOnce());
    await publish(authenticated);
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(cancelLogin).not.toHaveBeenCalled();
  }
);

it.each([signingIn(), reauth])(
  'completes after the host released output before attachment ($status.kind)',
  async (initial) => {
    const { view, cancelLogin, observed } = await mount(
      initial,
      [exited(initial, 0), authenticated],
      () => null
    );
    await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalledOnce());
    await expect.element(view.getByText(/Sign-in hasn’t been confirmed/)).not.toBeInTheDocument();
    expect(cancelLogin).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith(false));
  }
);

it.each([signingIn(), reauth])(
  'waits for verification when output disappears before the refresh ($status.kind)',
  async (initial) => {
    const { cancelLogin, publish, observed } = await mount(
      initial,
      [exited(initial, 0)],
      () => null
    );
    expect(mocks.complete).not.toHaveBeenCalled();
    await publish(authenticated);
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(cancelLogin).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith(false));
  }
);

const cancelled = (initial: typeof reauth) => ({ status: initial.status, login: null });
const otherLogin = { ...signingIn(), login: { ...signingIn().login, startedAt: 2 } };
it('keeps unrelated output errors even after a verified login', async () => {
  const { view, cancelLogin, observed } = await mount(
    reauth,
    [exited(reauth, 0), authenticated],
    () => {
      throw new WireError('DISCONNECTED', 'Lost connection');
    }
  );
  await expect.element(view.getByText('Lost connection')).toBeVisible();
  expect(mocks.complete).not.toHaveBeenCalled();
  expect(cancelLogin).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith(false));
});

it.each([
  { name: 'running re-login', early: [reauth] },
  { name: 'failure', early: [exited(reauth, 1)] },
  { name: 'signal', early: [exited(reauth, 0, 'SIGTERM')] },
  { name: 'replacement', early: [otherLogin, exited(otherLogin, 0)] },
])('preserves missing output errors for a $name', async ({ early }) => {
  const { view, publish, observed } = await mount(reauth, early, () => null);
  await expect.element(view.getByText(/Unknown live topic/)).toBeVisible();
  await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith(false));
  await publish(authenticated);
  expect(mocks.complete).not.toHaveBeenCalled();
});

it.each([
  { name: 'failed', after: { status: { kind: 'unauthenticated' }, login: null } },
  { name: 'interrupted', after: { status: { kind: 'unknown' }, login: null } },
  { name: 'still authenticated', after: authenticated },
] as const)(
  'requires a witnessed exit after an earlier probe cleared the login ($name)',
  async ({ after }) => {
    // A probe started before sign-in clears the running record. A subsequent failure or
    // signal then has no record to annotate, so only the final refresh reaches the dialog.
    const { view, publish } = await mount(signingIn(), [authenticated, after], () => null);
    expect(mocks.complete).not.toHaveBeenCalled();
    await expect.element(view.getByText(/Unknown live topic/)).toBeVisible();
    await publish(authenticated);
    expect(mocks.complete).not.toHaveBeenCalled();
  }
);

it('explains a missing terminal while unverified and keeps watching for a late success', async () => {
  const ended = exited(signingIn(), 0);
  const { view, publish, sendLoginInput } = await mount(signingIn(), [ended], () => null);
  const notice = view.getByText(/Sign-in hasn’t been confirmed/);
  await expect.element(notice).toBeVisible();
  // A negative refresh keeps the exited login record. It can also be the last update.
  await publish({ ...ended, status: { kind: 'unauthenticated' } });
  await expect.element(notice).toBeVisible();
  await userEvent.keyboard('x');
  expect(sendLoginInput).not.toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
  await publish(authenticated);
  expect(mocks.complete).toHaveBeenCalledOnce();
});

it('ignores verification after dismissal while the output is gone', async () => {
  const { view, publish, observed, cancelLogin } = await mount(
    reauth,
    [exited(reauth, 0)],
    () => null
  );
  await clickClose(view);
  await publish(authenticated);
  expect(mocks.complete).not.toHaveBeenCalled();
  await cleanup();
  await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith(false));
  expect(cancelLogin).toHaveBeenCalledOnce();
});

it.each([
  { name: 'exit 1, not signed in', initial: signingIn(), early: [exited(signingIn(), 1)] },
  { name: 'exit 1, still signed in', initial: reauth, early: [exited(reauth, 1)] },
  { name: 'killed', initial: reauth, early: [exited(reauth, 0, 'SIGTERM')] },
  { name: 'cancelled, not signed in', initial: signingIn(), early: [cancelled(signingIn())] },
  { name: 'cancelled, still signed in', initial: reauth, early: [cancelled(reauth)] },
  {
    name: 'superseded by another login',
    initial: signingIn(),
    early: [otherLogin, exited(otherLogin, 0)],
  },
])(
  'does not complete after an early end that is not a success ($name)',
  async ({ initial, early }) => {
    const { publish } = await mount(initial, [...early, authenticated]);
    await publish(authenticated);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.complete).not.toHaveBeenCalled();
  }
);

it('does not complete for an agent already signed in while its own login has no result yet', async () => {
  const { publish } = await mount(reauth, [reauth]);
  await publish(reauth);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(mocks.complete).not.toHaveBeenCalled();
});

it('stays complete when other agent-list updates arrive before the dialog reacts', async () => {
  const withOther = (codex: AuthStatusModelState, other: AuthStatusModelState) => ({
    list: { ...agents(codex), other: { providerId: 'other', name: 'Other', auth: other } },
  });
  const idle: AuthStatusModelState = { status: { kind: 'unauthenticated' }, login: null };
  const { publish } = await mount(signingIn(), [
    exited(signingIn(), 0),
    authenticated,
    // All before this dialog's reaction is installed: another provider's status changes, this
    // provider is re-probed (a new, equal snapshot), and another provider starts its own login.
    withOther(authenticated, idle),
    withOther({ status: { kind: 'authenticated' }, login: null }, idle),
    withOther(authenticated, signingIn()),
  ]);
  await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalledOnce());
  await publish(authenticated);
  expect(mocks.complete).toHaveBeenCalledOnce();
});
