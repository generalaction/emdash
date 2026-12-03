import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyGitCredentialsToEnv,
  GIT_CREDENTIAL_NONCE_ENV_VAR,
  GIT_CREDENTIAL_PORT_ENV_VAR,
  gitCredentialHelperCommand,
} from './env';

/*
 * Laws of the session env that routes Git credentials through Emdash (effective-account
 * mode). Git reads indexed GIT_CONFIG_KEY_n/VALUE_n entries first, then
 * GIT_CONFIG_PARAMETERS; later entries win.
 *
 * For every inherited env (indexed config pairs and a GIT_CONFIG_PARAMETERS string, with keys
 * and values containing quotes, spaces, `=` and empty values) and every host list:
 * 1. the config Git reads from the result is the inherited indexed pairs, then the inherited
 *    parameters, then, per host, an empty helper reset followed by the Emdash helper;
 * 2. dropping every empty-valued variable from the result (as VS Code's extension host does
 *    for child processes) does not change that config.
 *
 * Guards:
 * - b02e102020 (#3187) child processes lost the Emdash credential config: the empty helper
 *   reset travelled as an empty indexed value that editors drop, and inherited config lost
 *   its place in Git's evaluation order.
 */

type Pair = { key: string; value: string };

const text = fc.string({
  unit: fc.oneof(
    fc.constantFrom("'", ' ', '=', '\\', '"', '!', '$'),
    fc.string({ unit: 'grapheme-ascii', minLength: 1, maxLength: 1 })
  ),
  maxLength: 10,
});
const configKey = fc
  .tuple(fc.constantFrom('core', 'credential', 'http', 'user'), text)
  .map(([section, rest]) => `${section}.${rest.replaceAll("'", '')}x`);
const pair: fc.Arbitrary<Pair> = fc.record({ key: configKey, value: text });
const host = fc.constantFrom('github.com', 'gitlab.com', 'git.example.org:8443');

/** Git's quoting for GIT_CONFIG_PARAMETERS (sq_quote_buf): '...' with ' as '\''. */
function sq(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Decodes GIT_CONFIG_PARAMETERS the way Git's parser does ('key'='value' words). */
function decodeParameters(input: string): Pair[] {
  const pairs: Pair[] = [];
  let i = 0;
  const word = (): string => {
    let out = '';
    let any = false;
    while (i < input.length) {
      if (input[i] === "'") {
        const end = input.indexOf("'", i + 1);
        if (end === -1) throw new Error(`unterminated quote in ${JSON.stringify(input)}`);
        out += input.slice(i + 1, end);
        i = end + 1;
        any = true;
      } else if (input.startsWith("\\'", i)) {
        out += "'";
        i += 2;
        any = true;
      } else break;
    }
    if (!any) throw new Error(`expected a quoted word at ${i} in ${JSON.stringify(input)}`);
    return out;
  };
  while (i < input.length) {
    while (input[i] === ' ') i += 1;
    if (i >= input.length) break;
    const key = word();
    if (input[i] !== '=') throw new Error(`expected = at ${i} in ${JSON.stringify(input)}`);
    i += 1;
    pairs.push({ key, value: word() });
  }
  return pairs;
}

/** The config Git reads from an env: indexed entries, then parameters. */
function effectiveConfig(env: Record<string, string>): Pair[] {
  const pairs: Pair[] = [];
  const count = Number(env.GIT_CONFIG_COUNT ?? '0');
  for (let n = 0; n < count; n += 1) {
    const key = env[`GIT_CONFIG_KEY_${n}`];
    const value = env[`GIT_CONFIG_VALUE_${n}`];
    // Git refuses an indexed entry without its value; model that as a missing entry.
    if (key !== undefined && value !== undefined) pairs.push({ key, value });
  }
  if (env.GIT_CONFIG_PARAMETERS) pairs.push(...decodeParameters(env.GIT_CONFIG_PARAMETERS));
  return pairs;
}

function withoutEmptyValues(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
}

describe('git credential session env properties', () => {
  it('keeps inherited config in Git order and applies the Emdash helper last', () => {
    fc.assert(
      fc.property(
        fc.array(pair, { maxLength: 3 }),
        fc.array(pair, { maxLength: 3 }),
        fc.uniqueArray(host, { minLength: 1, maxLength: 3 }),
        fc.constantFrom('posix' as const, 'windows' as const),
        fc.string({ minLength: 1, maxLength: 12 }),
        (indexed, parameters, hosts, platform, nonce) => {
          const inherited: Record<string, string> = { PATH: '/usr/bin', HOME: '/home/u' };
          if (indexed.length > 0) inherited.GIT_CONFIG_COUNT = String(indexed.length);
          indexed.forEach((entry, n) => {
            inherited[`GIT_CONFIG_KEY_${n}`] = entry.key;
            inherited[`GIT_CONFIG_VALUE_${n}`] = entry.value;
          });
          if (parameters.length > 0) {
            inherited.GIT_CONFIG_PARAMETERS = parameters
              .map((entry) => `${sq(entry.key)}=${sq(entry.value)}`)
              .join(' ');
          }

          const env = applyGitCredentialsToEnv(
            inherited,
            { mode: 'effective-account', channel: { port: 4242, nonce }, hosts },
            platform
          );

          const helper = gitCredentialHelperCommand(platform);
          const expected = [
            ...indexed,
            ...parameters,
            ...hosts.flatMap((h) => [
              { key: `credential.https://${h}.helper`, value: '' },
              { key: `credential.https://${h}.helper`, value: helper },
            ]),
          ];
          expect(effectiveConfig(env)).toEqual(expected);
          expect(effectiveConfig(withoutEmptyValues(env))).toEqual(expected);
          expect(env[GIT_CREDENTIAL_PORT_ENV_VAR]).toBe('4242');
          expect(env[GIT_CREDENTIAL_NONCE_ENV_VAR]).toBe(nonce);
        }
      )
    );
  });
});
