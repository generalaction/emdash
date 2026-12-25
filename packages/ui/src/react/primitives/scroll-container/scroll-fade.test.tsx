/**
 * @vitest-environment jsdom
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ScrollContainer } from '.';
import { ScrollFade } from './scroll-fade';

afterEach(cleanup);

it('turns numeric fade size and padding into pixels', () => {
  const { container } = render(<ScrollFade size={24} padding={2} />);
  const viewport = container.querySelector<HTMLElement>('.scroll-fade__viewport')!;
  expect(viewport.style.getPropertyValue('--fade-size')).toBe('24px');
  expect(viewport.style.padding).toBe('2px');
});

it('constrains the viewport, not the wrapper, to maxHeight', () => {
  const { container } = render(<ScrollContainer maxHeight={320} style={{ minHeight: 0 }} />);
  const wrapper = container.querySelector<HTMLElement>('.scroll-fade')!;
  const viewport = container.querySelector<HTMLElement>('.scroll-fade__viewport')!;
  expect(viewport.style.maxHeight).toBe('320px');
  expect(wrapper.style.maxHeight).toBe('');
});
