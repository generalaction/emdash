/**
 * Surface — elevation scope component.
 *
 * Applies a surface scope class that CSS cascade picks up, so nested components
 * using bg-surface / bg-surface-emphasis automatically resolve to the right level.
 *
 * Usage:
 *   <Surface level="base">          sets .surface-base on the canvas
 *   <Surface level="elevated">      sets .surface-elevated on a dialog/tab
 */

import type { SurfaceScopeName, SurfaceStatusName } from '@emdash/theme';
import { cx } from '@styles/utilities/cx';
import React from 'react';

export interface SurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  /**
   * Explicit surface scope — an elevation level (`base`, `elevated`, …) or a
   * semantic role (`paper`). Sets the `.surface-<scope>` class on this element.
   * Omit when only `status` is needed — the cascade handles the level.
   */
  level?: SurfaceScopeName;
  /**
   * Status tint. Applies `.surface-<status>` which rebinds the generic
   * --surface-* cascade vars to the tinted status room. A ghost Button/Toggle/Tab
   * inside a status surface will automatically use tinted hover/selected states.
   * Can be combined with `level` to set both the elevation and the status tint.
   */
  status?: SurfaceStatusName;
}

export function Surface({ level, status, className, children, ...props }: SurfaceProps) {
  const elevationClass = level ? `surface-${level}` : undefined;
  const statusClass = status ? `surface-${status}` : undefined;

  return (
    <div className={cx(elevationClass, statusClass, className)} {...props}>
      {children}
    </div>
  );
}
