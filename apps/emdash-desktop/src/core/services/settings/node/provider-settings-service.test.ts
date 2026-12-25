import { describe, expect, it } from 'vitest';
import { providerCustomConfigEntrySchema } from './provider-config-schema';

describe('providerCustomConfigEntrySchema', () => {
  it('accepts extraArgs and env fields', () => {
    const input = {
      extraArgs: '--verbose',
      env: { MY_KEY: 'value' },
    };
    expect(providerCustomConfigEntrySchema.parse(input)).toEqual(input);
  });

  it('treats absent fields as undefined', () => {
    const result = providerCustomConfigEntrySchema.parse({});
    expect(result.extraArgs).toBeUndefined();
    expect(result.env).toBeUndefined();
  });

  it('strips unknown fields like cli, path, installSource (legacy fields)', () => {
    const result = providerCustomConfigEntrySchema.parse({
      cli: 'claude',
      path: '/usr/local/bin/claude',
      installSource: 'path',
    });
    expect((result as Record<string, unknown>).cli).toBeUndefined();
    expect((result as Record<string, unknown>).path).toBeUndefined();
    expect((result as Record<string, unknown>).installSource).toBeUndefined();
  });
});

