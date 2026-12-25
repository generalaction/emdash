import { confirmOpenExternalLink } from '@core/features/workbench/api/browser/open-external-link';
import { getDesktopWireClient } from './runtime/desktop-wire-client';

export function wireExternalLinkRequests() {
  void getDesktopWireClient().then(async (client) => {
    await client.host.events.subscribe(undefined, {
      onEvent: (event) => {
        if (event.type === 'external-link-open-requested') confirmOpenExternalLink(event.url);
      },
      onGap: () => {},
    });
  });
}
