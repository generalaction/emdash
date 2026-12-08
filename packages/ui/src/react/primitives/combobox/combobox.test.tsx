/** @vitest-environment jsdom */
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { Combobox } from './combobox';
import { comboboxListViewport } from './combobox.css';

it.each([undefined, false, true])(
  'contains scrolling unless opted out (scrollChaining=%s)',
  (scrollChaining) => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <Combobox.Root inline open>
        <Combobox.List scrollChaining={scrollChaining}>
          <Combobox.Item value="a">A</Combobox.Item>
        </Combobox.List>
      </Combobox.Root>
    );
    const viewport = container
      .querySelector('[data-slot="combobox-list"]')
      ?.closest('.scroll-fade__viewport');
    expect(viewport).toBeTruthy();
    expect(viewport!.classList.contains(comboboxListViewport)).toBe(!scrollChaining);
  }
);
