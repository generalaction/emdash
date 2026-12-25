import '@emdash/ui/style.css';
import '@renderer/index.css';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type {
  AgentConfigList,
  AuthPendingUrl,
  AuthStatusModelState,
} from '@emdash/core/runtimes/agent-config/api';
import { ok } from '@emdash/shared';
import { LiveLogSource } from '@emdash/wire/live';
import { defineContract } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { reaction, when } from 'mobx';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { agentsContract } from '@core/features/agents/api';
import { confirmOpenExternalLink } from '@core/features/workbench/api/browser/open-external-link';
import { COMMAND_CATALOG } from '@core/manifests/shared/command-catalog';
import { detectPlatformContext } from '@core/primitives/keybindings/api';
import { KeybindingService } from '@core/primitives/keybindings/browser/keybinding-service';
import { modalStore } from '@core/primitives/modals/react/modal-store';
import { scopes } from '@core/primitives/view-scopes/browser';
import { KeybindingDispatcher } from '@renderer/lib/keybindings/keybinding-dispatcher';
import { ModalRenderer } from '@renderer/lib/modal/modal-renderer';

// The real modal store, renderer and dialogs, with the app CSS so close animations run.
const mocks = vi.hoisted(() => ({ client: vi.fn(), openExternal: vi.fn(async () => undefined) }));
vi.mock('@core/features/agents/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAgentsClient: mocks.client,
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  openExternal: mocks.openExternal,
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getNavigation: () => ({ currentRef: { viewId: 'home', params: {}, key: 'home' } }),
}));

const CONFIRM = 'confirmExternalLinkModal';
const link: AuthPendingUrl = { id: '1', url: 'https://auth.example.invalid/first' };
const signingIn = (pendingUrl: AuthPendingUrl | null = null): AuthStatusModelState => ({
  status: { kind: 'unauthenticated' },
  login: { methodId: 'cli-login', startedAt: 1, pendingUrl, exit: null },
});
const agents = (auth: AuthStatusModelState): AgentConfigList => ({
  codex: { providerId: 'codex', name: 'Codex', auth },
});

let opened: string[];
beforeEach(() => {
  vi.clearAllMocks();
  opened = [];
  const stopWatching = reaction(
    () => modalStore.stack.map((entry) => entry.key),
    (keys, previous) => {
      for (const entry of modalStore.stack) {
        if (!previous.includes(entry.key)) opened.push(entry.id);
      }
      void keys;
    }
  );
  const platform = detectPlatformContext();
  const dispatcher = new KeybindingDispatcher(
    new KeybindingService(COMMAND_CATALOG.defs, platform),
    scopes,
    platform
  );
  const detach = dispatcher.attach(window);
  onTestFinished(() => {
    stopWatching();
    detach();
  });
});

afterEach(async () => {
  await cleanup();
  for (const entry of [...modalStore.stack]) modalStore.removeEntry(entry.key);
});

async function renderModals() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <button type="button" style={{ position: 'fixed', left: 0, top: 0, width: 40, height: 40 }}>
        app
      </button>
      <ModalRenderer />
    </QueryClientProvider>
  );
}

async function openSignIn(early: AuthStatusModelState[] = []) {
  const list = cell(agents({ status: { kind: 'unauthenticated' }, login: null }));
  const auth = expose(agentsContract.auth, { list }, { lingerMs: 0 });
  const output = new LiveLogSource();
  const contract = defineContract({
    auth: agentsContract.auth,
    loginOutput: agentsContract.loginOutput,
  });
  const wire = createTestWire(contract, { auth, loginOutput: () => output }, { validate: 'full' });
  mocks.client.mockResolvedValue({
    ...wire.client,
    // Like the host: the login record is published before `startLogin` resolves.
    startLogin: async () => {
      for (const state of [signingIn(), ...early]) {
        list.set(agents(state));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return ok();
    },
    resizeLogin: async () => ok(),
    cancelLogin: async () => ok(),
    markUrlHandled: async () => ok(),
  });
  onTestFinished(async () => {
    await cleanup();
    await wire.dispose();
    await auth.dispose();
  });
  const view = await renderModals();
  const settled = vi.fn();
  void modalStore
    .open('agentSignInModal', {
      providerId: 'codex',
      methodId: 'cli-login',
      providerName: 'Codex',
      host: LOCAL_HOST_REF,
    })
    .then(settled);
  if (early.length > 0) return { view, settled, publishLink: async () => {} };
  await expect.element(view.getByText('Sign in to Codex')).toBeInTheDocument();
  await expect.element(view.getByText('Starting sign-in terminal...')).not.toBeInTheDocument();
  return {
    view,
    settled,
    async publishLink() {
      list.set(agents(signingIn(link)));
      await new Promise(requestAnimationFrame);
    },
  };
}

/** After the animations settle: no entries, nothing visible, and clicks reach the app again. */
async function expectSettled() {
  await vi.waitFor(() => expect(modalStore.stack).toEqual([]), { timeout: 2000 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(modalStore.stack).toEqual([]);
  expect(document.querySelector('[role="dialog"], [data-slot="dialog-overlay"]')).toBeNull();
  expect(document.body.textContent).not.toContain('Open link?');
  expect(document.elementFromPoint(20, 20)?.textContent).toBe('app');
  expect(mocks.openExternal).not.toHaveBeenCalled();
}

const dismissals = {
  async Escape() {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true })
    );
  },
  async 'click outside'() {
    await userEvent.click(document.body, { position: { x: 2, y: 2 } });
  },
  async 'Close button'(view: Awaited<ReturnType<typeof openSignIn>>['view']) {
    view.getByText('Close', { exact: true }).element().focus();
    await userEvent.keyboard('{Enter}');
  },
};

it.each(Object.keys(dismissals) as Array<keyof typeof dismissals>)(
  'sign-in closed by %s offers no link that arrives during the close animation',
  async (how) => {
    const { view, publishLink } = await openSignIn();
    // Publish as soon as the dialog starts to close: a simulated click or key press can take
    // longer to return than the 100 ms close animation lasts.
    const linkPublished = when(() => modalStore.stack.some((entry) => entry.closing), {
      timeout: 2000,
    }).then(async () => {
      expect(modalStore.stack.map((entry) => entry.closing)).toEqual([true]);
      await publishLink();
    });
    await Promise.all([linkPublished, dismissals[how](view)]);
    await expectSettled();
    expect(opened).not.toContain(CONFIRM);
  }
);

it('removes a confirmation dismissed in the same tick it was opened', async () => {
  await renderModals();
  const dismiss = confirmOpenExternalLink(link.url);
  dismiss();
  expect(opened).toEqual([CONFIRM]);
  await expectSettled();
});

it('closes a confirmation dismissed after it finished opening', async () => {
  const view = await renderModals();
  const dismiss = confirmOpenExternalLink(link.url);
  await expect.element(view.getByText('Open link?')).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 300));
  dismiss();
  expect(modalStore.stack.map((entry) => entry.closing)).toEqual([true]);
  await expectSettled();
});

it('completes sign-in once when its login succeeded before the dialog started watching', async () => {
  const { settled } = await openSignIn([
    { ...signingIn(), login: { ...signingIn().login!, exit: { exitCode: 0, signal: null } } },
    { status: { kind: 'authenticated' }, login: null },
  ]);
  await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 2000 });
  expect(settled).toHaveBeenCalledWith({ success: true, data: undefined });
  await expectSettled();
  expect(settled).toHaveBeenCalledOnce();
});
