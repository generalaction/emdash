/**
 * generate/fill-gaps.ts
 *
 * Turns a full explicit scale (12 color strings) into a Ramp by adding the
 * contrast color for its solid step.
 *
 * Used for the "explicit scales" escape hatch in defineTheme:
 *   scales: { neutral: ['#111', '#222', ..., '#eee'] }
 */

import Color from 'colorjs.io';
import type { Ramp } from '../contract/roles';
import { pickContrastColor } from './color-format';

function pickContrastColorFromStep(solidStep: string): string {
  const c = new Color(solidStep);
  return pickContrastColor(c, undefined, 'srgb');
}

/** Convert an explicit 12-step scale into a full Ramp (steps + contrast). */
export function fillGaps(steps: Ramp['steps']): Ramp {
  const solidStep = steps[8]; // step 9 (0-indexed = 8)
  return { steps, contrast: pickContrastColorFromStep(solidStep) };
}
