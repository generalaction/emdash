import { describe, expect, it } from 'vitest';
import {
  canDoubleQuoteInWindowsShells,
  formatCommandLine,
  formatPowerShellBatchCommandLine,
  formatPowerShellNativeCommandLine,
  formatWindowsBatchCommandLine,
  quoteArg,
  quotePowerShellString,
  UnquotableShellArgumentError,
} from './command';

function expandCmdPercent(text: string, variables: Record<string, string>): string {
  let result = '';
  for (let index = 0; index < text.length;) {
    if (text[index] !== '%') {
      result += text[index++];
      continue;
    }
    const end = text.indexOf('%', index + 1);
    if (end === -1) {
      result += text[index++];
      continue;
    }
    const expression = text.slice(index + 1, end);
    const match = /^(\w+)(?::~(-?\d*),(-?\d*)|([^=]+)=([^=]*))?$/.exec(expression);
    if (!match || !(match[1] in variables)) {
      result += '%';
      index += 1;
      continue;
    }
    const value = variables[match[1]];
    if (match[2] !== undefined) {
      const start = Number(match[2] || 0);
      const length = match[3] !== undefined ? Number(match[3] || 0) : undefined;
      result += value.slice(start, length === undefined ? undefined : start + length);
    } else if (match[4]) {
      result += value.replaceAll(match[4], match[5] ?? '');
    } else {
      result += value;
    }
    index = end + 1;
  }
  return result;
}

describe('quoteArg', () => {
  it('quotes POSIX shell arguments', () => {
    expect(quoteArg('', 'posix')).toBe("''");
    expect(quoteArg('/home/user/project', 'posix')).toBe('/home/user/project');
    expect(quoteArg('/home/user/file name', 'posix')).toBe("'/home/user/file name'");
    expect(quoteArg('# comment', 'posix')).toBe("'# comment'");
    expect(quoteArg("a'; rm -rf /; echo '", 'posix')).toBe("'a'\\''; rm -rf /; echo '\\'''");
    expect(quoteArg('a\\', 'posix')).toBe("'a\\'");
    expect(quoteArg('=x', 'posix')).toBe('=x');
  });

  it('writes what fish reads inside single quotes between the quoted parts', () => {
    expect(quoteArg("it's", 'posix', 'fish')).toBe("'it'\\''s'");
    expect(quoteArg('a\\b', 'posix', 'fish')).toBe("'a\\b'");
    expect(quoteArg('a\\', 'posix', 'fish')).toBe("'a'\\\\");
    expect(quoteArg('a\\\\b', 'posix', 'fish')).toBe("'a'\\\\'\\b'");
  });

  it('quotes a word zsh would expand as =command', () => {
    expect(quoteArg('=sh', 'posix', 'zsh')).toBe("'=sh'");
    expect(quoteArg('a=b', 'posix', 'zsh')).toBe('a=b');
  });

  it('uses POSIX quoting for WSL arguments', () => {
    expect(quoteArg('$HOME/*.txt', 'wsl')).toBe("'$HOME/*.txt'");
  });

  it('escapes csh history expansion', () => {
    expect(quoteArg('hello!', 'csh')).toBe("'hello\\!'");
  });

  it('quotes cmd.exe arguments', () => {
    expect(quoteArg('', 'windows-cmd')).toBe('^"^"');
    expect(quoteArg('plain', 'windows-cmd')).toBe('plain');
    expect(quoteArg('a b&%x!', 'windows-cmd')).toBe('^"a b^&%%cd:~,%x^!^"');
    expect(quoteArg('C:\\My Files\\%x', 'windows-cmd')).toBe('^"C:\\My Files\\%%cd:~,%x^"');
    expect(() => quoteArg('line\nbreak', 'windows-cmd')).toThrow(UnquotableShellArgumentError);
  });

  it('uses Rust batch-file quoting for cmd and bat scripts', () => {
    expect(
      formatWindowsBatchCommandLine({
        command: 'C:\\Program Files\\provider.cmd',
        args: [
          'a&b',
          'a^b',
          '%PATH%',
          'a|b',
          'space here',
          'trailing\\',
          'a\\"b',
          'embedded"quote',
        ],
      })
    ).toBe(
      '"C:\\Program Files\\provider.cmd" "a&b" "a^b" "%%cd:~,%"P"ATH%%cd:~,%" "a|b" "space here" "trailing\\\\" "a\\\\""b" "embedded""quote"'
    );
    expect(() =>
      formatWindowsBatchCommandLine({ command: 'provider.cmd', args: ['line\nbreak'] })
    ).toThrow('Windows cmd arguments cannot contain carriage returns or line feeds');
  });

  it('starts cmd.exe with the batch-file line from PowerShell', () => {
    const cmd = 'C:\\Windows\\System32\\cmd.exe';
    const command = 'C:\\Program Files\\provider.cmd';
    expect(
      formatPowerShellBatchCommandLine(
        { command, args: ['run', 'a&b', '100%', "it's \u2019", 'say "hi"'] },
        cmd
      )
    ).toBe(
      "$PSNativeCommandArgumentPassing = 'Legacy'\n" +
        "& 'C:\\Windows\\System32\\cmd.exe' /e:ON /v:OFF /d /c " +
        `'"C:\\Program Files\\provider.cmd" "run" "a&b" "100%%cd:~,%" "it''s \u2019\u2019" "say ""hi"""'`
    );
    // The space makes PowerShell add the outer quotes for a line without arguments too.
    expect(formatPowerShellBatchCommandLine({ command, args: [] }, cmd)).toContain(
      `/c '"C:\\Program Files\\provider.cmd" '`
    );
    expect(() => formatPowerShellBatchCommandLine({ command, args: ['line\nbreak'] }, cmd)).toThrow(
      'Windows cmd arguments cannot contain carriage returns or line feeds'
    );
  });

  it('starts a native executable with the line it reads from PowerShell', () => {
    const command = "C:\\it's here\\agent.exe";
    const script = (rest: string) =>
      "$PSNativeCommandArgumentPassing = 'Legacy'\n$LASTEXITCODE = 1\n" +
      `& 'C:\\it''s here\\agent.exe'${rest}\nif (!$?) { exit $LASTEXITCODE }`;
    expect(
      formatPowerShellNativeCommandLine({
        command,
        args: ['run', '', 'a b\\', 'a"b c', "it's \u2019", 'one\ntwo'],
      })
    ).toBe(script(` '--%' 'run "" "a b\\\\" "a\\"b c" "it''s \u2019\u2019" "one\ntwo"'`));
    // The text between two percent signs always holds a quote, so it names no variable.
    expect(formatPowerShellNativeCommandLine({ command, args: ['%PATH%', '--%', '5\\%'] })).toBe(
      script(` '--%' '""%"PATH"%"" "--"%"" "5\\\\"%""'`)
    );
    expect(formatPowerShellNativeCommandLine({ command, args: [] })).toBe(script(''));
    for (const value of ['a\0b', 'a\ud800b']) {
      expect(() => formatPowerShellNativeCommandLine({ command, args: [value] })).toThrow(
        UnquotableShellArgumentError
      );
      expect(() => formatPowerShellNativeCommandLine({ command: value, args: [] })).toThrow(
        UnquotableShellArgumentError
      );
    }
  });

  it('preserves percent arguments under cmd expansion', () => {
    let seed = 0x3910b1;
    const random = () => ((seed = Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32;
    const values = ['100%', '%PATH%', '%A%%B%', '%%', 'a%b%c'];
    for (let index = 0; index < 200; index += 1) {
      const alphabet = 'abcXYZ%:~,=-^CMDCMDLINE';
      let value = '';
      for (let length = 1 + Math.floor(random() * 12), i = 0; i < length; i += 1) {
        value += alphabet[Math.floor(random() * alphabet.length)];
      }
      values.push(value);
    }
    const variables = {
      A: 'alpha',
      B: 'beta',
      PATH: 'path',
      b: 'bee',
      cd: 'C:\\work',
      CMDCMDLINE: 'cmdline',
    };
    values.push('%CMDCMDLINE:^=%', '%A:~0,1%', '%b:x=y%');
    for (const value of values) {
      for (const line of [
        formatWindowsBatchCommandLine({ command: 'x', args: [value] }),
        quoteArg(value, 'windows-cmd'),
      ]) {
        const expanded = expandCmdPercent(line, variables)
          .replaceAll('^^', '^')
          .replaceAll('"', '');
        expect(expanded).toContain(value);
      }
    }
  });

  it('quotes PowerShell arguments', () => {
    expect(quoteArg('', 'powershell')).toBe("''");
    expect(quoteArg('plain', 'powershell')).toBe('plain');
    expect(quoteArg("a b'c", 'powershell')).toBe("'a b''c'");
    expect(quoteArg('*', 'powershell')).toBe("'*'");
    expect(quoteArg('a?', 'powershell')).toBe("'a?'");
    expect(quoteArg('~', 'powershell')).toBe("'~'");
    expect(quoteArg('it\u2019s', 'powershell')).toBe("'it\u2019\u2019s'");
  });

  it.each([
    'plain',
    'start',
    '-c',
    '--name',
    '--name=a-b',
    'C:\\a\\b_c.txt',
    '/tmp/a.b',
    'k=v',
    '1.50',
  ])('leaves the plain PowerShell word %s bare', (value) => {
    expect(quoteArg(value, 'powershell')).toBe(value);
  });

  it.each(["'", '\u2018', '\u2019', '\u201a', '\u201b'])(
    'doubles %s, which PowerShell reads as a single quote',
    (quote) => {
      expect(quoteArg(quote, 'powershell')).toBe(`'${quote}${quote}'`);
      expect(quoteArg(`a${quote}b`, 'powershell')).toBe(`'a${quote}${quote}b'`);
    }
  );

  it.each([
    ['a low double quote', '\u201e'],
    ['a left double quote', '\u201c'],
    ['a right double quote', '\u201d'],
    ['a reversed double quote', '\u201f'],
    ['an en dash', '\u2013'],
    ['an em dash', '\u2014'],
    ['a horizontal bar', '\u2015'],
    ['a next-line character', '\u0085'],
    ['a no-break space', '\u00a0'],
    ['a zero-width space', '\u200b'],
    ['a line separator', '\u2028'],
    ['a control character', '\u0001'],
    ['an accented letter', '\u00e9'],
    ['an emoji', '\u{1f600}'],
  ])('single-quotes %s for PowerShell', (_name, character) => {
    for (const value of [character, `${character}a`, `a${character}b`, `a${character}`]) {
      expect(quoteArg(value, 'powershell')).toBe(`'${value}'`);
    }
  });

  it('keeps separate PowerShell arguments apart when they hold typographic double quotes', () => {
    expect(
      formatCommandLine(
        { command: 'printf', args: ['\u201c', '\u201ca b\u201c', '\u201d'] },
        'powershell'
      )
    ).toBe("& printf '\u201c' '\u201ca b\u201c' '\u201d'");
  });

  it.each(['-a.b', '-DX=1.2', '-a:b', '-a:'])(
    'quotes the dash word %s, which PowerShell can split in two',
    (value) => {
      expect(quoteArg(value, 'powershell')).toBe(`'${value}'`);
    }
  );

  it('refuses only the exact PowerShell stop-parsing token', () => {
    expect(() => quoteArg('--%', 'powershell')).toThrow(UnquotableShellArgumentError);
    expect(quoteArg('--%x', 'powershell')).toBe("'--%x'");
    expect(quoteArg('\u2013\u2013%', 'powershell')).toBe("'\u2013\u2013%'");
  });
});

describe('quotePowerShellString', () => {
  it.each([
    ['', "''"],
    ['plain', "'plain'"],
    ['--%', "'--%'"],
    ["it's", "'it''s'"],
    ['\u2018a\u2019 \u201ab\u201b', "'\u2018\u2018a\u2019\u2019 \u201a\u201ab\u201b\u201b'"],
    ['\u201ca\u201d $b', "'\u201ca\u201d $b'"],
  ])('writes %j as a PowerShell string literal', (value, literal) => {
    expect(quotePowerShellString(value)).toBe(literal);
  });
});

describe('canDoubleQuoteInWindowsShells', () => {
  it.each([
    'C:/Users/Alice Smith/repo',
    'C:\\Users\\Alice Smith\\.ssh\\known_hosts',
    '[example.com]:2222',
    "it's (a) & b; c | d ^ e",
    // Single quotes, dashes and U+201F are ordinary characters between double quotes.
    '\u2018a\u2019 \u201ab\u201b \u201f \u2013\u2014\u2015',
    'J\u00fcrgen \u4e2d\u6587 \u{1f600}',
  ])('accepts %j, which every Windows shell keeps', (value) => {
    expect(canDoubleQuoteInWindowsShells(value)).toBe(true);
  });

  it.each([
    ['a dollar sign', 'a$b'],
    ['a backtick', 'a`b'],
    ['a percent sign', 'a%b'],
    ['an exclamation mark', 'a!b'],
    ['a double quote', 'a"b'],
    ['a left double quote', 'a\u201cb'],
    ['a right double quote', 'a\u201db'],
    ['a low double quote', 'a\u201eb'],
    ['a NUL byte', 'a\0b'],
    ['a tab', 'a\tb'],
    ['a line feed', 'a\nb'],
    ['a carriage return', 'a\rb'],
    ['a delete character', 'a\u007fb'],
    ['a next-line character', 'a\u0085b'],
    ['a line separator', 'a\u2028b'],
    ['a paragraph separator', 'a\u2029b'],
    ['a doubled backslash', 'a\\\\b'],
    ['a trailing backslash', 'a b\\'],
    ['an unpaired surrogate', 'a\ud800b'],
  ])('rejects %s', (_name, value) => {
    expect(canDoubleQuoteInWindowsShells(value)).toBe(false);
  });
});

describe('formatCommandLine', () => {
  it('formats a command and its arguments for the requested shell', () => {
    expect(
      formatCommandLine(
        {
          command: '/opt/Emdash Server/bin/emdash',
          args: ['start', '--socket', '/tmp/emdash socket'],
        },
        'posix'
      )
    ).toBe("'/opt/Emdash Server/bin/emdash' start --socket '/tmp/emdash socket'");
  });

  it('uses the PowerShell invocation operator', () => {
    expect(
      formatCommandLine(
        {
          command: 'C:\\Program Files\\Emdash\\emdash.exe',
          args: ['start', '--name', "David's task"],
        },
        'powershell'
      )
    ).toBe("& 'C:\\Program Files\\Emdash\\emdash.exe' start --name 'David''s task'");
  });
});
