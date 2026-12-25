import '@renderer/index.css';
import { afterEach, describe, expect, it } from 'vitest';

// Tailwind generates no rule at all for a colour name the theme does not define, so
// `text-destructive` and the like would silently do nothing.
describe.each(['emlight', 'emdark'])('theme colour aliases in %s', (theme) => {
  afterEach(() => {
    document.documentElement.classList.remove(theme);
    document.body.replaceChildren();
  });

  function styleOf(className: string): CSSStyleDeclaration {
    document.documentElement.classList.add(theme);
    const element = document.createElement('div');
    element.className = className;
    document.body.appendChild(element);
    return getComputedStyle(element);
  }

  it.each([
    ['text-muted-foreground', 'text-foreground-muted'],
    ['text-destructive', 'text-foreground-destructive'],
  ])('%s looks like %s, not like normal text', (alias, token) => {
    expect(styleOf(alias).color).toBe(styleOf(token).color);
    expect(styleOf(alias).color).not.toBe(styleOf('text-foreground').color);
  });

  it('bg-muted looks like bg-background-1', () => {
    expect(styleOf('bg-muted').backgroundColor).toBe(styleOf('bg-background-1').backgroundColor);
    expect(styleOf('bg-muted').backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
  });
});
