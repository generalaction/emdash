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
  installed: false,
} as unknown as CatalogSkill;

afterEach(async () => {
  await cleanup();
});

async function renderCard(shown = skill) {
  const onClick = vi.fn();
  const onInstall = vi.fn();
  const onUninstall = vi.fn();
  const { container } = await render(
    <SkillCard skill={shown} onInstall={onInstall} onUninstall={onUninstall} onClick={onClick} />
  );
  return { container, onClick, onInstall, onUninstall };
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

  it('uninstalls the installation it shows, not just its catalog id', async () => {
    const installed = {
      ...skill,
      installed: true,
      installId: 'skillssh-acme-tools-review-a0771ab7',
      localPath: '/skills/skillssh-acme-tools-review-a0771ab7',
    };
    const { container, onClick, onInstall, onUninstall } = await renderCard(installed);

    container.querySelector('button')!.focus();
    await userEvent.keyboard('{Enter}');

    expect(onUninstall).toHaveBeenCalledExactlyOnceWith(installed);
    expect(onInstall).not.toHaveBeenCalled();
    expect(onClick).not.toHaveBeenCalled();
  });
});
