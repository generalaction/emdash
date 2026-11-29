import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileTransport } from '../transport';
import { createPinoLogger } from './index';

// Fake credentials only.
const CREDENTIAL_HEADERS: Record<string, string> = {
  authorization: 'Digest username="alice", response="fakeresponse01"',
  Authorization: 'NTLM fakentlm02',
  'proxy-authorization': 'Digest username="bob", response="fakeresponse03"',
  'Proxy-Authorization': 'Negotiate fakenegotiate04',
  cookie: 'session=fakesession05',
  Cookie: 'session=fakesession06',
  'set-cookie': 'sid=fakesid07; Path=/',
  'Set-Cookie': 'sid=fakesid08; Path=/',
  'x-api-key': 'fakeapikey09',
  'x-auth-token': 'fakeauthtoken10',
  'x-emdash-token': 'fakeemdashtoken11',
  'private-token': 'fakeprivatetoken12',
};
const SECRETS = Object.values(CREDENTIAL_HEADERS).map((value) => value.match(/fake\w+/)![0]);

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function captureLines(): { lines: string[]; write(line: string): void } {
  const lines: string[] = [];
  return { lines, write: (line) => void lines.push(line) };
}

describe('createPinoLogger structured redaction', () => {
  it('redacts credential headers in a headers field without the string scan', () => {
    const destination = captureLines();
    const logger = createPinoLogger({ destination });

    logger.warn('request failed', {
      headers: { ...CREDENTIAL_HEADERS, accept: 'application/json' },
    });

    const [line] = destination.lines;
    for (const secret of SECRETS) expect(line).not.toContain(secret);
    const record = JSON.parse(line) as { headers: Record<string, string> };
    for (const key of Object.keys(CREDENTIAL_HEADERS)) {
      expect(record.headers[key]).toBe('[REDACTED]');
    }
    expect(record.headers.accept).toBe('application/json');
  });

  it('redacts array-valued credential headers without the string scan', () => {
    const destination = captureLines();
    const logger = createPinoLogger({ destination });

    logger.warn('request failed', {
      headers: { authorization: ['Digest fakearray20'], 'set-cookie': ['sid=fakearray21'] },
    });

    expect(destination.lines[0]).not.toMatch(/fake\w+/);
  });

  it('redacts dashed credential headers logged as top-level fields', () => {
    const destination = captureLines();
    const logger = createPinoLogger({ destination });

    logger.warn('request failed', {
      'proxy-authorization': 'Digest response="fakeresponse13"',
      cookie: 'session=fakesession14',
      'x-api-key': 'fakeapikey15',
    });

    expect(destination.lines[0]).not.toMatch(/fake\w+/);
  });

  it('redacts canonical-case credential headers logged as top-level fields', () => {
    const destination = captureLines();
    const logger = createPinoLogger({ destination });

    logger.warn('request failed', {
      Authorization: 'Digest fakecanonical30',
      'Proxy-Authorization': 'NTLM fakecanonical31',
      Cookie: 'sid=fakecanonical32',
      'Set-Cookie': 'sid=fakecanonical33',
    });

    expect(destination.lines[0]).not.toMatch(/fake\w+/);
  });

  it('keeps credential headers nested deeper out of the file through the string scan', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-pino-test-'));
    tempDirs.push(dir);
    const path = join(dir, 'test.log');
    const transport = createFileTransport({ path });
    const logger = createPinoLogger({ destination: transport.asDestination() });

    logger.error('request failed', {
      error: { config: { headers: CREDENTIAL_HEADERS } },
    });
    await transport.flush();

    const written = await readFile(path, 'utf8');
    for (const secret of SECRETS) expect(written).not.toContain(secret);
    expect(JSON.parse(written)).toMatchObject({
      error: { config: { headers: { 'Proxy-Authorization': '[REDACTED]', cookie: '[REDACTED]' } } },
    });
  });
});
