import { describe, expect, it } from 'vitest';
import {
  formatCommandLine,
  formatWindowsBatchCommandLine,
  quoteArg,
  UnquotableShellArgumentError,
} from './command';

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
    expect(quoteArg('a b&%x!', 'windows-cmd')).toBe('^"a b^&^%x^!^"');
    expect(quoteArg('C:\\My Files\\%x', 'windows-cmd')).toBe('^"C:\\My Files\\^%x^"');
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
      '"C:\\Program Files\\provider.cmd" "a&b" "a^b" "%%cd:~,%%PATH%%cd:~,%%" "a|b" "space here" "trailing\\\\" "a\\\\""b" "embedded""quote"'
    );
    expect(() =>
      formatWindowsBatchCommandLine({ command: 'provider.cmd', args: ['line\nbreak'] })
    ).toThrow('Windows cmd arguments cannot contain carriage returns or line feeds');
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
