import { cx } from '@styles/utilities/cx';
import type { ComponentProps } from 'react';
import { composerShell } from './chat-composer.css';
import { composerThemeScope } from './composer-contract.css';

/**
 * The composer's shell (background, border, radius) without the editor, for read-only
 * surfaces that sit where a composer would, such as a subagent's status bar.
 */
export function ComposerSurface({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div className={composerThemeScope}>
      <div {...props} className={cx(composerShell({ hasBand: false }), className)} />
    </div>
  );
}
