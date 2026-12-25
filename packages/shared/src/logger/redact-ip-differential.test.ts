import { describe, expect, it } from 'vitest';
import { redactAll, redactSecrets } from './redact';
import { addressCases, fragments } from './redact-ip-cases';

/**
 * Main's PII patterns, verbatim from 38847cc833 (before the IP scanners). The secret patterns did
 * not change, so `redactSecrets` followed by these is main's `redactAll`; that equivalence was
 * checked against main's module over every generated case when this test was written.
 */
const MAIN_PII_PATTERNS: Array<[RegExp, string | ((match: string) => string)]> = [
  [/\b(git|hg|svn)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1@[REDACTED_HOST]'],
  [/\b(?:[A-F0-9]{2}:){5}[A-F0-9]{2}\b/gi, '[REDACTED_MAC]'],
  [/(?<![\w.%+-])[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]'],
  [/\b(?:[A-F0-9]{1,4}:){2,7}[A-F0-9]{1,4}\b/gi, '[REDACTED_IP]'],
  [/\/Users\/[^\s/]+/gi, '/Users/[REDACTED_USER]'],
  [/\/home\/[^\s/]+/g, '/home/[REDACTED_USER]'],
  [/[A-Z]:\\Users\\[^\s\\]+/gi, (match) => `${match.slice(0, 9)}[REDACTED_USER]`],
];

function mainRedactAll(value: string): string {
  return MAIN_PII_PATTERNS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement as string),
    redactSecrets(value)
  );
}

describe('IP redaction against main', () => {
  const cases = addressCases();

  it('generates every form in every context', () => {
    // 14 forms, 10 of them with letters and so an upper-case variant; 19 contexts; 3 serializations.
    expect(cases).toHaveLength(24 * 19 * 3);
  });

  it('never leaves an address fragment that main removes', () => {
    const regressions = cases.flatMap(({ label, address, input }) => {
      const main = mainRedactAll(input);
      const branch = redactAll(input);
      const leaked = fragments(address, 3).filter((f) => !main.includes(f) && branch.includes(f));
      return leaked.length ? [`${label}: ${JSON.stringify(branch)} leaks ${leaked.join(' ')}`] : [];
    });
    expect(regressions).toEqual([]);
  });

  it('masks every address whole in every context', () => {
    const leaks = cases.flatMap(({ label, address, input, context }) => {
      const branch = redactAll(input);
      const leaked = fragments(address, 4).filter(
        (f) => branch.includes(f) && !context.includes(f)
      );
      return leaked.length ? [`${label}: ${JSON.stringify(branch)} keeps ${leaked.join(' ')}`] : [];
    });
    expect(leaks).toEqual([]);
  });
});

describe('PII redaction against main', () => {
  it('does not make main-masked home names or MAC addresses readable', () => {
    const cases = [
      [String.raw`/home/\u0438\u0432...`, String.raw`\u0438\u0432`],
      [String.raw`"/home/\303\251lodie/repo"`, String.raw`\303\251lodie`],
      ['/home/CORP\\alice', 'CORP\\alice'],
      ['/home/"kim"/repo', '"kim"'],
      ['/Users/"kim"/repo', '"kim"'],
      [String.raw`C:\Users\"kim"\repo`, '"kim"'],
      ['mac:aa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff'],
      ['node:aa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff'],
      ['device:aa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff'],
      ['interface:aa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff'],
      ['source:aa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff'],
    ] as const;

    const regressions = cases.flatMap(([input, secret]) => {
      const main = mainRedactAll(input);
      const branch = redactAll(input);
      return !main.includes(secret) && branch.includes(secret)
        ? [`${JSON.stringify(input)}: ${JSON.stringify(branch)} exposes ${secret}`]
        : [];
    });

    expect(regressions).toEqual([]);
  });
});
