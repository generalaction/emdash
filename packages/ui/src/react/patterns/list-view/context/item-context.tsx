import * as React from 'react';
import type { ItemContextValue } from '../core/types';

const ItemCtx = React.createContext<ItemContextValue<any> | null>(null);

export function ItemContextProvider<T>({
  value,
  children,
}: {
  value: ItemContextValue<T>;
  children: React.ReactNode;
}): React.ReactElement {
  return <ItemCtx.Provider value={value}>{children}</ItemCtx.Provider>;
}

/** Returns the current item, its id and its index (per section in a sectioned List, flat otherwise). */
export function useItemCtx<T>(): ItemContextValue<T> {
  const ctx = React.useContext(ItemCtx);
  if (!ctx) throw new Error('useItemCtx must be used inside a <Item>');
  return ctx as ItemContextValue<T>;
}
