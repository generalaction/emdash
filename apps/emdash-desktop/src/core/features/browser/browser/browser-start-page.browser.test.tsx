import '@emdash/ui/style.css';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserStartPage } from './browser-start-page';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('BrowserStartPage', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function render(devServerUrls: string[], onOpenUrl = vi.fn()) {
    await act(async () => {
      root.render(<BrowserStartPage devServerUrls={devServerUrls} onOpenUrl={onOpenUrl} />);
    });
    return Array.from(host.querySelectorAll('button'));
  }

  function rowText(button: HTMLButtonElement): string[] {
    return Array.from(button.querySelectorAll('span.block'), (span) => span.textContent ?? '');
  }

  it('lists every local server with its title and address', async () => {
    const buttons = await render([
      'http://[::1]:5173/',
      'https://[::1]:8443/',
      'http://[::1]/',
      'http://localhost:5174/',
      'http://127.0.0.1:3000/',
      'https://example.localhost/',
    ]);

    expect(host.querySelector('h2')?.textContent).toBe('Local servers');
    expect(buttons.map(rowText)).toEqual([
      ['Port 5173', '[::1]:5173'],
      ['Port 8443', '[::1]:8443'],
      ['[::1]', '[::1]'],
      ['Port 5174', 'localhost:5174'],
      ['Port 3000', '127.0.0.1:3000'],
      ['example.localhost', 'example.localhost'],
    ]);
  });

  it('opens the IPv6 loopback URL when its row is clicked', async () => {
    const onOpenUrl = vi.fn();
    const buttons = await render(['http://[::1]:5173/'], onOpenUrl);
    expect(buttons).toHaveLength(1);

    await act(async () => buttons[0].click());

    expect(onOpenUrl).toHaveBeenCalledExactlyOnceWith('http://[::1]:5173/');
  });

  it('leaves out URLs that are not on this machine', async () => {
    const buttons = await render([
      'http://[::2]:5173/',
      'http://[::]:5173/',
      'http://192.168.1.10:3000/',
      'https://example.com:5173/',
    ]);

    expect(buttons).toHaveLength(0);
    expect(host.querySelector('h2')).toBeNull();
  });
});
