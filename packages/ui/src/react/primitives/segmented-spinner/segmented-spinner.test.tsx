/**
 * @vitest-environment jsdom
 */
import { render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { SegmentedSpinnerIcon } from '.';
import * as styles from './segmented-spinner.css';

it('renders one styled line per segment, spread over the full circle', () => {
  const { container } = render(<SegmentedSpinnerIcon />);
  const lines = [...container.querySelectorAll('line')];
  expect(lines.map((line) => line.getAttribute('class'))).toEqual(styles.segment);
  expect(lines[1].getAttribute('transform')).toBe(`rotate(${360 / styles.segment.length} 12 12)`);
});
