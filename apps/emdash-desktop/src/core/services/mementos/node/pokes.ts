import { pokeChannel } from '@emdash/wire/state';
import type { MementoModelKey } from '@core/primitives/mementos/api';

export type MementoPoke = {
  subjectKind?: string;
  subjectKey?: string;
};

export const mementoPokes = {
  value: pokeChannel<MementoPoke>('mementos:value'),
};

export function matchMementoKey(key: MementoModelKey): (payload: MementoPoke) => boolean {
  return (payload) =>
    (payload.subjectKind === undefined || payload.subjectKind === key.kind) &&
    (payload.subjectKey === undefined || payload.subjectKey === key.key);
}
