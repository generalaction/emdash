import { repositoryPluginRegistry } from '@emdash/plugins/repository';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { invalidateAllProviderRepositories } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import { getIntegrationsClient } from './client';
import { invalidateProviderAccountState } from './use-provider-accounts';

/** Refresh the shared inventory for changes made by any connection or account flow. */
export function useIntegrationAccountEvents(): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    const invalidateRepositoriesIfRelevant = (providerId?: string) => {
      if (!providerId || repositoryPluginRegistry.get(providerId)) {
        invalidateAllProviderRepositories();
      }
    };
    void getIntegrationsClient().then(async (client) => {
      const nextUnsubscribe = await client.events.subscribe(undefined, {
        onEvent: (event) => {
          void invalidateProviderAccountState(queryClient);
          invalidateRepositoriesIfRelevant(event.providerId);
        },
        onGap: () => {
          void invalidateProviderAccountState(queryClient);
          invalidateAllProviderRepositories();
        },
      });
      if (disposed) nextUnsubscribe();
      else unsubscribe = nextUnsubscribe;
    });

    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [queryClient]);
}
