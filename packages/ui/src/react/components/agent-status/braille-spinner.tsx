import { cx } from '@styles/utilities/cx';
import * as React from 'react';
import * as styles from './braille-spinner.css';

const WAVE_FRAMES = [
  '⠈',
  '⠉',
  '⠋',
  '⠓',
  '⠒',
  '⠐',
  '⠐',
  '⠒',
  '⠖',
  '⠦',
  '⠤',
  '⠠',
  '⠠',
  '⠤',
  '⠦',
  '⠖',
  '⠒',
  '⠐',
  '⠐',
  '⠒',
  '⠓',
  '⠋',
  '⠉',
  '⠈',
] as const;

const FRAME_INTERVAL_MS = 80;

export type BrailleSpinnerProps = Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'>;

function useBrailleFrame() {
  const [frameIndex, setFrameIndex] = React.useState(0);

  React.useEffect(() => {
    // Show a static frame instead of cycling when the user opts out of motion.
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const interval = setInterval(() => {
      setFrameIndex((index) => (index + 1) % WAVE_FRAMES.length);
    }, FRAME_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  return WAVE_FRAMES[frameIndex];
}

/**
 * Terminal-style braille-frame text spinner. Inherits the ambient font size,
 * so size it through the surrounding text context.
 */
function BrailleSpinner({ className, ...props }: BrailleSpinnerProps) {
  const frame = useBrailleFrame();

  return (
    <span aria-hidden="true" {...props} className={cx(styles.spinner, className)}>
      {frame}
    </span>
  );
}

export { BrailleSpinner };
