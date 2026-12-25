import { afterEach, describe, expect, it, vi } from 'vitest';
import { openInPageFragment } from './index';

describe('openInPageFragment', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('updates the current document hash for an in-page link', () => {
    const location = { hash: '' };
    vi.stubGlobal('window', { location });

    expect(openInPageFragment('#details')).toBe(true);
    expect(location.hash).toBe('#details');
  });

  it('does not claim external links', () => {
    vi.stubGlobal('window', { location: { hash: '' } });

    expect(openInPageFragment('https://example.com')).toBe(false);
  });
});
