import { describe, expect, it } from 'vitest';
import { feedbackLimitError, selectFeedbackImages } from './feedback-limits';

const MB = 1024 * 1024;

function file(name: string, type: string, size = 1): File {
  return new File([new Uint8Array(size)], name, { type });
}

const png = (name = 'a.png', size?: number) => file(name, 'image/png', size);
const log = (size?: number) => file('emdash-diagnostics.log', 'text/plain', size);

describe('selectFeedbackImages', () => {
  it('accepts PNG, JPEG, WebP and GIF', () => {
    const files = ['png', 'jpeg', 'webp', 'gif'].map((type) => file(`a.${type}`, `image/${type}`));
    expect(selectFeedbackImages(files, 0, false)).toEqual({ accepted: files, error: null });
  });

  it.each([
    ['a.svg', 'image/svg+xml'],
    ['a.heic', 'image/heic'],
    // Some platforms report no type for HEIC files.
    ['b.heic', ''],
    ['a.pdf', 'application/pdf'],
  ])('refuses %s (%s) but keeps the images added with it', (name, type) => {
    const image = png();
    const { accepted, error } = selectFeedbackImages([file(name, type), image], 0, false);
    expect(accepted).toEqual([image]);
    expect(error).toBe(`"${name}" is not a supported image. Use PNG, JPEG, WebP or GIF.`);
  });

  it('refuses images over 5 MB', () => {
    const atLimit = png('ok.png', 5 * MB);
    const { accepted, error } = selectFeedbackImages(
      [atLimit, png('big.png', 5 * MB + 1)],
      0,
      false
    );
    expect(accepted).toEqual([atLimit]);
    expect(error).toBe('"big.png" is larger than the 5 MB image limit.');
  });

  it('keeps room for the diagnostic log within the 5 files', () => {
    const files = [png('1.png'), png('2.png'), png('3.png')];
    expect(selectFeedbackImages(files, 2, false)).toEqual({ accepted: files, error: null });
    const withLog = selectFeedbackImages(files, 2, true);
    expect(withLog.accepted).toEqual(files.slice(0, 2));
    expect(withLog.error).toContain('up to 5 files');
    expect(selectFeedbackImages(files, 5, true).accepted).toEqual([]);
  });
});

describe('feedbackLimitError', () => {
  it('allows feedback at every limit', () => {
    const images = [png('1.png', 5 * MB), png('2.png', 2 * MB)];
    expect(feedbackLimitError('x'.repeat(10_000), images, log(MB))).toBeNull();
  });

  it('limits the content to 10,000 characters as sent', () => {
    expect(feedbackLimitError('x'.repeat(10_001), [], null)).toContain(
      '10,001 of 10,000 characters'
    );
    expect(feedbackLimitError(`${'x'.repeat(9_998)}\n`, [], null)).toBeNull();
    expect(feedbackLimitError(`${'x'.repeat(9_999)}\n`, [], null)).toContain('too long');
  });

  it('counts the diagnostic log as one of 5 files', () => {
    const images = Array.from({ length: 5 }, () => png());
    expect(feedbackLimitError('x', images, null)).toBeNull();
    expect(feedbackLimitError('x', images, log())).toContain('up to 5 files');
  });

  it('limits the diagnostic log to 1 MB and all attachments to 8 MB', () => {
    expect(feedbackLimitError('x', [], log(MB + 1))).toContain('diagnostic log is larger');
    const images = [png('1.png', 4 * MB), png('2.png', 4 * MB)];
    expect(feedbackLimitError('x', images, null)).toBeNull();
    expect(feedbackLimitError('x', images, log())).toContain('8 MB total limit');
  });
});
