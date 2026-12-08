import { describe, expect, it, vi } from 'vitest';

const toastWarning = vi.hoisted(() => vi.fn());

vi.mock('@emdash/ui/react/primitives', () => ({
  toast: { warning: toastWarning },
}));

import { notifyPtyInputRefused } from './notify-input-refused';

describe('notifyPtyInputRefused', () => {
  it('shows the tailored warning description for each refusal reason', () => {
    const limits = { maxChars: 8_192, maxAgeMs: 30_000 };

    notifyPtyInputRefused('size', limits);
    expect(toastWarning).toHaveBeenLastCalledWith('Some typed input was not sent', {
      description:
        'The terminal was not ready yet, and input past 8,192 characters is not kept. Type it again once it is ready.',
    });

    notifyPtyInputRefused('age', limits);
    expect(toastWarning).toHaveBeenLastCalledWith('Some typed input was not sent', {
      description:
        'The terminal was not ready within 30 s, so what was typed meanwhile was discarded.',
    });

    notifyPtyInputRefused('gap', limits);
    expect(toastWarning).toHaveBeenLastCalledWith('Some typed input was not sent', {
      description:
        'The connection dropped before the terminal was ready, so what was typed meanwhile was discarded. Pause briefly, then retype the whole line once it is ready.',
    });

    notifyPtyInputRefused('unavailable', limits);
    expect(toastWarning).toHaveBeenLastCalledWith('Some typed input was not sent', {
      description:
        'Input typed while the session was unavailable was discarded. Pause briefly, then retype the whole line once it is ready.',
    });
  });
});
