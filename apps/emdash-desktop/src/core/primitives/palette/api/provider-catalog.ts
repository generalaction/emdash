import type { PaletteProviderDef } from './provider';

export interface PaletteProviderCatalog<TProviders extends readonly PaletteProviderDef[]> {
  readonly providers: TProviders;
  byKeyword(keyword: string): TProviders[number] | undefined;
}

export function definePaletteProviderCatalog<
  const TProviders extends readonly PaletteProviderDef[],
>(providers: TProviders): PaletteProviderCatalog<TProviders> {
  const kinds = new Set<string>();
  const byKeyword = new Map<string, TProviders[number]>();

  for (const provider of providers) {
    if (kinds.has(provider.kind)) {
      throw new Error(`Duplicate palette provider kind: ${provider.kind}`);
    }
    if (byKeyword.has(provider.keyword)) {
      throw new Error(`Duplicate palette provider keyword: ${provider.keyword}`);
    }
    kinds.add(provider.kind);
    byKeyword.set(provider.keyword, provider);
  }

  const definitions = Object.freeze([...providers]) as unknown as TProviders;
  return Object.freeze({
    providers: definitions,
    byKeyword: (keyword: string) => byKeyword.get(keyword),
  });
}
