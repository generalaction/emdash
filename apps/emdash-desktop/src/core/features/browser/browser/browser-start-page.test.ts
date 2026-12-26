import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BrowserStartPage, formatServerAddress, formatServerTitle } from './browser-start-page';

function renderStartPage(devServerUrls: string[]): string {
  return renderToStaticMarkup(
    createElement(BrowserStartPage, { devServerUrls, onOpenUrl: () => {} })
  );
}

describe('formatServerAddress', () => {
  it('shows host and port for local dev server URLs', () => {
    expect(formatServerAddress('http://localhost:5174/')).toBe('localhost:5174');
    expect(formatServerAddress('http://[::1]:5173/')).toBe('[::1]:5173');
  });

  it('omits the port when the URL uses the protocol default', () => {
    expect(formatServerAddress('https://example.localhost/')).toBe('example.localhost');
    expect(formatServerAddress('http://[::1]/')).toBe('[::1]');
  });

  it('falls back to the raw URL when parsing fails', () => {
    expect(formatServerAddress('not a url')).toBe('not a url');
  });
});

describe('formatServerTitle', () => {
  it.each([
    ['http://localhost:5174/', 'Port 5174'],
    ['http://127.0.0.1:3000/', 'Port 3000'],
    ['http://[::1]:5173/', 'Port 5173'],
    ['https://[::1]:8443/', 'Port 8443'],
  ])('names the port of the loopback URL %s', (url, title) => {
    expect(formatServerTitle(url)).toBe(title);
  });

  it.each([
    ['http://localhost/', 'localhost'],
    ['http://[::1]/', '[::1]'],
    ['https://example.localhost/', 'example.localhost'],
  ])('uses the address when %s has no explicit port', (url, title) => {
    expect(formatServerTitle(url)).toBe(title);
  });
});

describe('BrowserStartPage', () => {
  it.each([
    'http://[::1]:5173/',
    'https://[::1]:8443/',
    'http://[::1]/',
    'http://localhost:5174/',
    'http://127.0.0.1:3000/',
    'https://example.localhost/',
  ])('lists the local server %s', (url) => {
    const markup = renderStartPage([url]);
    expect(markup).toContain('Local servers');
    expect(markup).toContain(formatServerAddress(url));
  });

  it.each([
    'http://[::2]:5173/',
    'http://[::]:5173/',
    'http://192.168.1.10:3000/',
    'https://example.com:5173/',
    'not a url',
  ])('does not list %s', (url) => {
    expect(renderStartPage([url])).not.toContain('Local servers');
  });
});
