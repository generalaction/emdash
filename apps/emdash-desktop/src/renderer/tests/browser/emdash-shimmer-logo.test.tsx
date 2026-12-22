import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { EmdashShimmerLogo } from '@core/primitives/app-identity/browser/emdash-shimmer-logo';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function stubReducedMotion(reduced: boolean) {
  const originalMatchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
    const mql = originalMatchMedia(query);
    if (query !== REDUCED_MOTION_QUERY) return mql;
    return {
      matches: reduced,
      media: query,
      onchange: null,
      addListener: mql.addListener.bind(mql),
      removeListener: mql.removeListener.bind(mql),
      addEventListener: mql.addEventListener.bind(mql),
      removeEventListener: mql.removeEventListener.bind(mql),
      dispatchEvent: mql.dispatchEvent.bind(mql),
    };
  });
}

function getLogoElements(container: ParentNode) {
  const svg = container.querySelector<SVGSVGElement>('svg');
  const gradient = svg?.querySelector<SVGLinearGradientElement>('linearGradient');
  if (!svg || !gradient) throw new Error('EmdashShimmerLogo SVG gradient not rendered');
  return { svg, gradient };
}

function seekTranslateX(
  svg: SVGSVGElement,
  gradient: SVGLinearGradientElement,
  seconds: number
): number {
  svg.pauseAnimations();
  svg.setCurrentTime(seconds);
  const { animVal } = gradient.gradientTransform;
  return animVal.numberOfItems === 0 ? 0 : animVal.getItem(0).matrix.e;
}

describe('EmdashShimmerLogo', () => {
  afterEach(async () => {
    try {
      await cleanup();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('plays one shimmer sweep then stays stationary past prior repeat cycles', async () => {
    stubReducedMotion(false);
    const { container } = await render(<EmdashShimmerLogo />);
    const { svg, gradient } = getLogoElements(container);

    expect(seekTranslateX(svg, gradient, 0)).toBeCloseTo(0, 2);
    expect(seekTranslateX(svg, gradient, 3.15)).toBeCloseTo(499, 1);
    expect(seekTranslateX(svg, gradient, 6.5)).toBeCloseTo(998, 1);

    const postTimes = [7.5, 10.15, 17.15, 24.15];
    const postPositions = postTimes.map((t) => seekTranslateX(svg, gradient, t));
    for (const [i, pos] of postPositions.entries()) {
      expect(pos, `expected stationary gradient at t=${postTimes[i]}s`).toBeCloseTo(
        postPositions[0],
        4
      );
      expect(
        Math.abs(pos) < 0.01 || Math.abs(pos - 998) < 0.01,
        `expected off-logo resting translateX (0 or 998) at t=${postTimes[i]}s, got ${pos.toFixed(2)}`
      ).toBe(true);
    }
  });

  it('does not animate when prefers-reduced-motion: reduce is active', async () => {
    stubReducedMotion(true);
    const { container } = await render(<EmdashShimmerLogo />);
    const { svg, gradient } = getLogoElements(container);

    for (const t of [0, 3.15, 6.5, 10.15]) {
      expect(seekTranslateX(svg, gradient, t)).toBe(0);
      expect(gradient.gradientTransform.animVal.numberOfItems).toBe(0);
    }
  });
});
