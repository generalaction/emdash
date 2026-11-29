const OSC_INTRODUCER = '\x1b]';
const BEL = '\x07';

/**
 * Removes BEL-terminated OSC sequences (`ESC ] … BEL`) from terminal output. Same result as
 * `value.replace(/\x1b\][^\x07]*\x07/g, '')`, in linear time: that regex scans to the end
 * of the output from every `ESC ]` when no BEL follows, which is quadratic on output such
 * as `ESC ] x` repeated.
 *
 * Each `ESC ]` ends at the first BEL after it, and the scan resumes after that BEL. Once an
 * introducer has no BEL after it, no later introducer can have one either.
 */
export function stripBelTerminatedOsc(value: string): string {
  let start = value.indexOf(OSC_INTRODUCER);
  if (start === -1) return value;
  let result = '';
  let copied = 0;
  while (start !== -1) {
    const end = value.indexOf(BEL, start + OSC_INTRODUCER.length);
    if (end === -1) break;
    result += value.slice(copied, start);
    copied = end + BEL.length;
    start = value.indexOf(OSC_INTRODUCER, copied);
  }
  return copied === 0 ? value : result + value.slice(copied);
}
