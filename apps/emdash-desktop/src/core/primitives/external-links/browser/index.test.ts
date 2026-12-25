import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalLinkProvider, openInPageFragment, useMarkdownLinkOpener } from './index';

describe('openInPageFragment', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('replaces the current hash without adding a Back or Forward entry', () => {
    const location = { hash: '' };
    const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
      location.hash = url;
    });
    vi.stubGlobal('window', { location, history: { state: { page: 1 }, replaceState } });

    expect(openInPageFragment('#details')).toBe(true);
    expect(location.hash).toBe('#details');
    expect(replaceState).toHaveBeenCalledWith({ page: 1 }, '', '#details');
  });

  it('does not claim external links', () => {
    vi.stubGlobal('window', { location: { hash: '' } });

    expect(openInPageFragment('https://example.com')).toBe(false);
  });

  it('keeps malformed percent fragments as raw IDs', () => {
    const replaceState = vi.fn();
    const getElementById = vi.fn();
    vi.stubGlobal('window', { location: { hash: '' }, history: { state: null, replaceState } });
    vi.stubGlobal('document', { getElementById, getElementsByName: vi.fn(() => []) });

    expect(openInPageFragment('#100%')).toBe(true);
    expect(getElementById).toHaveBeenCalledWith('100%');
  });

  it('handles fragments through the Markdown link opener', () => {
    const replaceState = vi.fn();
    const openExternal = vi.fn();
    vi.stubGlobal('window', { location: { hash: '' }, history: { state: null, replaceState } });
    let openLink: ((href: string) => boolean) | undefined;
    function Probe() {
      openLink = useMarkdownLinkOpener();
      return null;
    }

    renderToStaticMarkup(
      createElement(
        ExternalLinkProvider,
        { openExternalLink: openExternal } as unknown as ComponentProps<
          typeof ExternalLinkProvider
        >,
        createElement(Probe)
      )
    );

    expect(openLink?.('#details')).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, '', '#details');
    expect(openExternal).not.toHaveBeenCalledWith();
  });
});
