import { Dialog, Toaster } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import type { SubmitFeedbackResult } from '@core/primitives/desktop-host/api/host-contract';
import { EMDASH_ISSUES_NEW_URL } from '@core/primitives/urls/api/urls';
import { FeedbackModal } from './feedback-modal';
import '@emdash/ui/style.css';

type SubmitInput = {
  content: string;
  files: { filename: string; mimeType: string; bytes: Uint8Array }[];
};

const SIGNED_OUT = { user: null, isSignedIn: false, hasAccount: false };
const SIGNED_IN = {
  user: { userId: 'u1', username: 'ada', avatarUrl: '', email: 'ada@example.com' },
  isSignedIn: true,
  hasAccount: true,
};

const mocks = vi.hoisted(() => ({
  getSession: vi.fn<() => Promise<unknown>>(),
  signIn: vi.fn<() => Promise<unknown>>(),
  submitFeedback: vi.fn<(input: SubmitInput) => Promise<SubmitFeedbackResult>>(),
  complete: vi.fn(),
}));

vi.mock('@core/features/account/api/browser/client', () => ({
  getAccountClient: async () => ({ getSession: mocks.getSession, signIn: mocks.signIn }),
}));
vi.mock('@core/features/integrations/api/browser/use-provider-accounts', () => ({
  useAccounts: () => ({ data: [] }),
  invalidateProviderAccountState: async () => undefined,
}));
vi.mock('@core/features/updates/contributions/app-stores', () => ({
  getUpdateStore: () => ({ currentVersion: '1.2.3' }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({ complete: mocks.complete, dismiss: vi.fn() }),
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => ({
    getPlatformDisplayName: async () => 'Linux 6.8 (x64)',
    getDiagnosticLogAttachment: async () => ({
      filename: 'emdash-diagnostics.log',
      mimeType: 'text/plain',
      content: 'log line',
    }),
    submitFeedback: mocks.submitFeedback,
  }),
}));

beforeEach(async () => {
  await page.viewport(1000, 800);
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue(SIGNED_IN);
  mocks.submitFeedback.mockResolvedValue({ success: true });
});

afterEach(async () => {
  await cleanup();
});

const signInButton = page.getByRole('button', { name: 'Sign in', exact: true });
const details = page.getByLabelText('Feedback details');
const sendButton = page.getByRole('button', { name: 'Send Feedback' });
const issueLink = page.getByRole('link', { name: 'Open GitHub Issue instead' });

async function renderModal() {
  await render(
    <QueryClientProvider client={new QueryClient()}>
      <Dialog.Root open>
        <Dialog.Content>
          <FeedbackModal />
        </Dialog.Content>
      </Dialog.Root>
      <Toaster />
    </QueryClientProvider>
  );
}

async function renderForm() {
  await renderModal();
  await expect.element(details).toBeVisible();
}

const image = (name: string, type = 'image/png') => new File(['x'], name, { type });

function transfer(files: File[]) {
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  return data;
}

function drop(files: File[]) {
  details
    .element()
    .dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer(files) })
    );
}

function paste(files: File[]) {
  details
    .element()
    .dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: transfer(files) }));
}

const attachedNames = () =>
  [...document.querySelectorAll<HTMLElement>('[aria-label^="Remove "]')].map((button) =>
    button.getAttribute('aria-label')!.slice('Remove '.length)
  );

describe('signed out', () => {
  it('offers sign-in and the GitHub issue link instead of the form', async () => {
    mocks.getSession.mockResolvedValue(SIGNED_OUT);
    await renderModal();

    await expect.element(signInButton).toBeEnabled();
    await expect.element(page.getByText(/Sign in to your Emdash account to send/)).toBeVisible();
    await expect.element(issueLink).toHaveAttribute('href', EMDASH_ISSUES_NEW_URL);
    await expect.element(details).not.toBeInTheDocument();
    expect(mocks.submitFeedback).not.toHaveBeenCalled();
  });

  it('shows neither the form nor the sign-in prompt while the session loads', async () => {
    let respond!: (session: unknown) => void;
    mocks.getSession.mockReturnValue(new Promise((resolve) => (respond = resolve)));
    await renderModal();

    await expect.element(page.getByRole('status')).toHaveTextContent('Loading account...');
    await expect.element(signInButton).not.toBeInTheDocument();
    await expect.element(details).not.toBeInTheDocument();

    respond(SIGNED_IN);
    await expect.element(details).toBeVisible();
  });

  it('shows the form once signed in', async () => {
    mocks.getSession.mockResolvedValue(SIGNED_OUT);
    let finish!: (result: unknown) => void;
    mocks.signIn.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await renderModal();
    await signInButton.click();

    await expect.element(page.getByRole('button', { name: 'Signing in...' })).toBeDisabled();
    await expect.element(issueLink).toBeVisible();

    mocks.getSession.mockResolvedValue(SIGNED_IN);
    finish({ success: true, user: SIGNED_IN.user });
    await expect.element(details).toBeVisible();
    await expect.element(signInButton).not.toBeInTheDocument();
  });

  it('shows why signing in failed and allows another attempt', async () => {
    mocks.getSession.mockResolvedValue(SIGNED_OUT);
    mocks.signIn.mockResolvedValue({ success: false, error: 'Sign in timed out' });
    await renderModal();
    await signInButton.click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Sign in timed out');
    await expect.element(signInButton).toBeEnabled();
  });
});

describe('signed in', () => {
  it('sends the feedback with images and the diagnostic log', async () => {
    await renderForm();
    await details.fill('Great app');
    drop([image('a.png'), image('b.webp', 'image/webp')]);
    await page.getByRole('checkbox', { name: 'Include diagnostic logs' }).click();
    await sendButton.click();

    await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalledTimes(1));
    const { content, files } = mocks.submitFeedback.mock.calls[0]![0];
    expect(content).toBe(
      'Great app\n\nEmdash Version: 1.2.3\nPlatform: Linux 6.8 (x64)\n' +
        'Diagnostic Logs: attached by user opt-in'
    );
    expect(files.map(({ filename, mimeType }) => [filename, mimeType])).toEqual([
      ['a.png', 'image/png'],
      ['b.webp', 'image/webp'],
      ['emdash-diagnostics.log', 'text/plain'],
    ]);
    expect(new TextDecoder().decode(files[2]!.bytes)).toBe('log line');
    await expect.element(page.getByText('Feedback sent')).toBeVisible();
  });

  it('offers only supported image types in the file picker', async () => {
    await renderForm();
    expect(document.querySelector<HTMLInputElement>('input[type="file"]')!.accept).toBe(
      'image/png,image/jpeg,image/webp,image/gif'
    );
  });

  it.each([
    ['dropped', 'logo.svg', 'image/svg+xml', drop],
    ['dropped', 'photo.heic', '', drop],
    ['pasted', 'photo.heic', 'image/heic', paste],
  ])('refuses a %s %s', async (_, name, type, add) => {
    await renderForm();
    add([image(name, type), image('ok.png')]);

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent(`"${name}" is not a supported image. Use PNG, JPEG, WebP or GIF.`);
    expect(attachedNames()).toEqual(['ok.png']);

    add([image('ok2.png')]);
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
    expect(attachedNames()).toEqual(['ok.png', 'ok2.png']);
  });

  it('attaches at most 5 files', async () => {
    await renderForm();
    drop([1, 2, 3, 4, 5, 6].map((n) => image(`${n}.png`)));

    await expect.element(page.getByRole('alert')).toHaveTextContent('up to 5 files');
    expect(attachedNames()).toEqual(['1.png', '2.png', '3.png', '4.png', '5.png']);
  });

  it('counts the diagnostic log as one of the 5 files', async () => {
    await renderForm();
    await details.fill('Great app');
    drop([1, 2, 3, 4, 5].map((n) => image(`${n}.png`)));
    await page.getByRole('checkbox', { name: 'Include diagnostic logs' }).click();
    await sendButton.click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('up to 5 files');
    expect(mocks.submitFeedback).not.toHaveBeenCalled();

    (page.getByLabelText('Remove 5.png').element() as HTMLElement).click();
    await sendButton.click();
    await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalledTimes(1));
    expect(mocks.submitFeedback.mock.calls[0]![0].files).toHaveLength(5);
  });

  it('refuses content over the limit before sending', async () => {
    await renderForm();
    await details.fill('x'.repeat(10_000));
    await sendButton.click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('of 10,000 characters');
    expect(mocks.submitFeedback).not.toHaveBeenCalled();
  });

  it('shows the error from the server and keeps the draft', async () => {
    const error = 'This account cannot send feedback.';
    mocks.submitFeedback.mockResolvedValue({ success: false, signInRequired: false, error });
    await renderForm();
    await details.fill('Great app');
    await sendButton.click();

    await expect.element(page.getByRole('alert')).toHaveTextContent(error);
    await expect.element(page.getByText('Failed to send feedback')).toBeVisible();
    // Once in the form and once in the toast.
    await vi.waitFor(() => expect(page.getByText(error).elements()).toHaveLength(2));
    await expect.element(details).toHaveValue('Great app');
    await expect.element(issueLink).toBeVisible();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it('asks to sign in again when the session expired, then restores the draft', async () => {
    const error = 'Your Emdash session expired. Sign in again.';
    mocks.submitFeedback.mockImplementation(async () => {
      mocks.getSession.mockResolvedValue({ ...SIGNED_OUT, hasAccount: true });
      return { success: false, signInRequired: true, error };
    });
    await renderForm();
    await details.fill('Great app');
    drop([image('a.png')]);
    await sendButton.click();

    await expect.element(signInButton).toBeEnabled();
    await expect.element(page.getByRole('alert')).toHaveTextContent(error);
    await expect.element(details).not.toBeInTheDocument();

    mocks.signIn.mockImplementation(async () => {
      mocks.getSession.mockResolvedValue(SIGNED_IN);
      return { success: true, user: SIGNED_IN.user };
    });
    await signInButton.click();
    await expect.element(details).toHaveValue('Great app');
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
    expect(attachedNames()).toEqual(['a.png']);
  });
});
