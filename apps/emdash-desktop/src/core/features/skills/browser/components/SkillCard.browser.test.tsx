import type { CatalogSkill } from '@emdash/core/primitives/skills/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { SkillCard } from './SkillCard';

vi.mock('./SkillIconRenderer', () => ({ SkillIconRenderer: () => null }));

const skill = {
  id: 'review',
  displayName: 'Review',
  description: 'Reviews changes',
} as unknown as CatalogSkill;

afterEach(async () => {
  await cleanup();
});

async function renderCard() {
  const onClick = vi.fn();
  const onInstall = vi.fn();
  const { container } = await render(
    <SkillCard
      skill={skill}
      isInstalled={false}
      onInstall={onInstall}
      onUninstall={vi.fn()}
      onClick={onClick}
    />
  );
  return { container, onClick, onInstall };
}

describe('SkillCard', () => {
  it('card opens on Enter and has no nested button', async () => {
    const { container, onClick } = await renderCard();
    container.querySelector<HTMLElement>('[role="button"]')!.focus();
    await userEvent.keyboard('{Enter}');
    expect(onClick).toHaveBeenCalledTimes(1);
    await userEvent.keyboard(' ');
    expect(onClick).toHaveBeenCalledTimes(2);

    expect(container.querySelector('button button')).toBeNull();
  });

  it('installs without opening the card when Enter is pressed on the install button', async () => {
    const { container, onClick, onInstall } = await renderCard();

    container.querySelector('button')!.focus();
    await userEvent.keyboard('{Enter}');

    expect(onInstall).toHaveBeenCalledExactlyOnceWith('review');
    expect(onClick).not.toHaveBeenCalled();
  });
});
