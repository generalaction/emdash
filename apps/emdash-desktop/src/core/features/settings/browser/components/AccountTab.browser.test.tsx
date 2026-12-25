import type * as primitives from '@emdash/ui/react/primitives';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), signOut: vi.fn() }));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<typeof primitives>()),
  useToast: () => ({ toast: Object.assign(vi.fn(), { error: mocks.toastError }) }),
}));
vi.mock('@core/features/account/api/browser/useAccount', () => ({
  useAccountSession: () => ({
    data: { isSignedIn: true, hasAccount: true, user: { username: 'kim' } },
    isLoading: false,
  }),
  useAccountHealth: () => ({ data: true }),
  useAccountSignIn: () => ({ isPending: false }),
  useAccountSignOut: () => ({ mutateAsync: mocks.signOut, isPending: false }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => async () => ({ success: true }),
}));
vi.mock('./ServerUnavailableMessage', () => ({ ServerUnavailableMessage: () => null }));

import { AccountTab } from './AccountTab';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function signOut() {
  await act(async () => root.render(<AccountTab />));
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Sign Out')!;
  await act(async () => button.click());
  expect(mocks.signOut).toHaveBeenCalledOnce();
}

it('shows an error when sign-out fails', async () => {
  mocks.signOut.mockResolvedValue({ success: false, error: 'keychain is locked' });
  await signOut();
  expect(mocks.toastError).toHaveBeenCalledWith('Sign out failed', {
    description: 'keychain is locked',
  });
});

it('shows no error when sign-out succeeds', async () => {
  mocks.signOut.mockResolvedValue({ success: true });
  await signOut();
  expect(mocks.toastError).not.toHaveBeenCalled();
});
