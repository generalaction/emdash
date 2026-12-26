import type { ReactNode } from 'react';
import * as styles from './show-hide.css';

export interface ShowHideProps {
  /** Whether children are currently displayed. */
  visible: boolean;
  children: ReactNode;
}

/**
 * Keeps children mounted while toggling their visibility, preserving React
 * and DOM state (terminals, scroll positions, form inputs). Visible children
 * render through `display: contents`, so the wrapper adds no layout box.
 */
export function ShowHide({ visible, children }: ShowHideProps) {
  return (
    <div data-slot="show-hide" data-hidden={visible ? undefined : ''} className={styles.root}>
      {children}
    </div>
  );
}
