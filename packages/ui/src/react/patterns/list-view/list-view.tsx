import { cx } from '@styles/utilities/cx';
import * as React from 'react';
import * as styles from './list-view.css';

// ── Root ──────────────────────────────────────────────────────────────────────

function ListViewRoot({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div data-slot="list-view" className={cx(styles.root, className)} {...props} />;
}

// ── Toolbar ───────────────────────────────────────────────────────────────────

/**
 * ListView.Toolbar — sticky header above the list.
 * Place ToggleGroups, SearchInputs, sort Selects, and filter buttons here.
 * Multiple children are stacked as flex-column rows.
 */
function Toolbar({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div data-slot="list-view-toolbar" className={cx(styles.toolbar, className)} {...props} />;
}

// ── Body ──────────────────────────────────────────────────────────────────────

/**
 * ListView.Body — the flex-1 scroll region.
 * Place a single `ListView.List` inside here.
 */
function Body({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div data-slot="list-view-body" className={cx(styles.body, className)} {...props} />;
}

// ── Footer ────────────────────────────────────────────────────────────────────

/**
 * ListView.Footer — absolute overlay pinned to the bottom of the root.
 * Use for floating selection bars or pagination indicators that appear
 * on top of the list without displacing it.
 */
function Footer({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div data-slot="list-view-footer" className={cx(styles.footer, className)} {...props} />;
}

export { ListViewRoot, Toolbar, Body, Footer };
