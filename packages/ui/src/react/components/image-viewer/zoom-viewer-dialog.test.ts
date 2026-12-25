import type { ReactZoomPanPinchContentRef } from 'react-zoom-pan-pinch';
import { describe, expect, it, vi } from 'vitest';
import { fitContentToView, zoomBoundsForFitScale } from './zoom-viewer-dialog';

function controlsFor(content: number, wrapper: number) {
  const centerView = vi.fn();
  const size = (px: number) => ({ offsetWidth: px, offsetHeight: px });
  const controls = {
    instance: { wrapperComponent: size(wrapper), contentComponent: size(content) },
    centerView,
  } as unknown as ReactZoomPanPinchContentRef;
  return { controls, centerView };
}

describe('zoom viewer fit', () => {
  it('fits content 4x the viewport', () => {
    const { controls, centerView } = controlsFor(4000, 1000);
    expect(fitContentToView(controls)).toBe(0.25);
    expect(centerView).toHaveBeenCalledWith(0.25, 0);
    expect(zoomBoundsForFitScale(0.25).minScale).toBeLessThanOrEqual(0.25);
  });

  it('keeps the regular zoom-out limit for content that already fits', () => {
    expect(zoomBoundsForFitScale(1).minScale).toBe(0.5);
    expect(zoomBoundsForFitScale(12).minScale).toBe(0.5);
  });
});
