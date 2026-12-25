import * as React from 'react';
import type { SectionContextValue } from '../core/types';

const SectionCtx = React.createContext<SectionContextValue<any> | null>(null);

export function SectionContextProvider<T>({
  value,
  children,
}: {
  value: SectionContextValue<T>;
  children: React.ReactNode;
}): React.ReactElement {
  return <SectionCtx.Provider value={value}>{children}</SectionCtx.Provider>;
}

/** Returns the current section's key, items, and count. */
export function useSectionCtx<T>(): SectionContextValue<T> {
  const ctx = React.useContext(SectionCtx);
  if (!ctx) throw new Error('useSectionCtx must be used inside a <Section>');
  return ctx as SectionContextValue<T>;
}
