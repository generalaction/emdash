import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { formatWindowsBatchCommandLine } from './command';

// Laws for the arguments of a batch file:
// - a batch file that passes `%*` on once, as the npm, pnpm and Yarn shims do, delivers every
//   argument unchanged;
// - when `call` has cmd.exe read them again, no parameter or variable is put in their place, and
//   everything stays inside its quotes.
// The models below follow cmd.exe and the Microsoft C runtime, not the code under test.

const TIMEOUT = Math.max(15_000, (fc.readConfigureGlobal().numRuns ?? 100) * 2);

const pieces = fc.constantFrom(
  ...['a', 'Z', '7', '_', ' ', '\t', '^', '%', '%', '%%', '%1', '%*', '%~1', '%NAME%'],
  ...['%NAME:~0,1%', '%2Fb', ':', 'C:\\dir', '!', '"', '""', '\\', '\\"', '&', '|', '<', '>'],
  ...['(', ')', "'", '*', '~', ',', ';', '=', '-', '/', '\u0001', '\u201c', '\u00a0', 'é', '🎉']
);
const argArb = fc.oneof(
  fc.constantFrom('50%', '100%', 'a:b', 'C:\\dir', 'run', ''),
  fc.array(pieces, { maxLength: 10 }).map((parts) => parts.join(''))
);
const argsArb = fc.array(argArb, { minLength: 1, maxLength: 5 });

/** The text cmd.exe puts in place of `%*`: the line after the command, each `%` neutralized. */
function batchParameters(args: string[]): string {
  const prefix = '"x.cmd" ';
  const line = formatWindowsBatchCommandLine({ command: 'x.cmd', args });
  expect(line.startsWith(prefix)).toBe(true);
  return line.slice(prefix.length).replaceAll('%%cd:~,%', '%');
}

/** How a program reads its arguments: `""` inside quotes is one literal quote. */
function programArguments(text: string): string[] {
  const args: string[] = [];
  let current: string | undefined;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const slashes = /^\\*/.exec(text.slice(index))![0].length;
    if (slashes > 0 && text[index + slashes] === '"') {
      current = (current ?? '') + '\\'.repeat(Math.floor(slashes / 2));
      index += slashes;
      if (slashes % 2 === 1) {
        current += '"';
        continue;
      }
    }
    const character = text[index]!;
    if (character === '"') {
      current ??= '';
      if (quoted && text[index + 1] === '"') {
        current += '"';
        index += 1;
      } else quoted = !quoted;
    } else if (!quoted && (character === ' ' || character === '\t')) {
      if (current !== undefined) args.push(current);
      current = undefined;
    } else current = (current ?? '') + character;
  }
  if (current !== undefined) args.push(current);
  return args;
}

/** Percent handling in a batch file, with no variable defined; collects what `%` refers to. */
function readAgain(text: string): { text: string; parameters: string[]; names: string[] } {
  const parameters: string[] = [];
  const names: string[] = [];
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '%') {
      result += text[index];
      continue;
    }
    const rest = text.slice(index + 1);
    if (rest.startsWith('%')) {
      result += '%';
      index += 1;
    } else if (/^[\d*~]/.test(rest)) {
      parameters.push(rest.slice(0, 2));
    } else {
      const name = /^([^%:]*)[%:]/.exec(rest)?.[1];
      if (name === undefined) continue;
      names.push(name);
      index += name.length + 1;
    }
  }
  return { text: result, parameters, names };
}

describe('batch file arguments (property)', () => {
  it(
    'reach a program unchanged through a batch file that passes them on once',
    () => {
      fc.assert(
        fc.property(argsArb, (args) => {
          expect(programArguments(batchParameters(args))).toEqual(args);
        })
      );
    },
    TIMEOUT
  );

  it(
    'stay quoted, with nothing put in their place, when `call` has them read again',
    () => {
      fc.assert(
        fc.property(argsArb, (args) => {
          let text = batchParameters(args);
          // A wrapper that calls a wrapper has them read more than twice.
          for (let pass = 0; pass < 3; pass += 1) {
            const again = readAgain(text);
            expect(again.parameters).toEqual([]);
            expect(again.names.filter((name) => /^\w/.test(name))).toEqual([]);
            text = again.text;
            const outsideQuotes = text.replaceAll(/"[^"]*"/g, '');
            expect(outsideQuotes).not.toMatch(/["&|<>^()%]/);
          }
        })
      );
    },
    TIMEOUT
  );
});
