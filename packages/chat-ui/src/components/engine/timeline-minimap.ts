export const MINIMAP_MIN_PROMPTS = 2;
export const MINIMAP_JUMP_INSET = 24;
export const MINIMAP_MARK_WIDTH = 24;
export const MINIMAP_IDLE_WIDTH = 8;

/** Find the first prompt at or after a transcript row. */
export function promptIndexAtOrAfter(rows: readonly number[], row: number): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid] < row) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function railHitArea(gutter: number) {
  const offset = gutter >= 48 ? 32 : 0;
  const maxWidth = offset === 0 ? 8 : 40;
  return { offset, width: Math.min(maxWidth, Math.max(0, gutter - offset)) };
}

export function scrollTranscriptFromRail(event: WheelEvent, scroll: HTMLElement): void {
  if (
    event.defaultPrevented ||
    event.ctrlKey ||
    event.shiftKey ||
    !event.deltaY ||
    Math.abs(event.deltaX) > Math.abs(event.deltaY)
  ) {
    return;
  }
  event.preventDefault();
  const scale =
    event.deltaMode === WheelEvent.DOM_DELTA_PAGE
      ? scroll.clientHeight
      : event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 16
        : 1;
  scroll.scrollBy({ top: event.deltaY * scale, behavior: 'instant' });
}
