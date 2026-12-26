import { useEffect, useRef } from 'react';
import { confirmRegistry } from './confirm-registry';

export interface UseConfirmOptions {
  readonly enabled?: boolean;
}

export function useConfirm(onConfirm: () => void, options: UseConfirmOptions = {}): void {
  const onConfirmRef = useRef(onConfirm);
  const enabledRef = useRef(options.enabled ?? true);
  onConfirmRef.current = onConfirm;
  enabledRef.current = options.enabled ?? true;

  useEffect(
    () =>
      confirmRegistry.register({
        trigger: () => onConfirmRef.current(),
        isEnabled: () => enabledRef.current,
      }),
    []
  );
}
