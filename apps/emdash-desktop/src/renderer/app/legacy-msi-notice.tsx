import { Alert } from '@emdash/ui/react/primitives';
import { useEffect, useState } from 'react';
import {
  ARTIFACT_PREFIX,
  PRODUCT_NAME,
} from '@core/primitives/app-identity/api/app-identity';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';

export const LEGACY_MSI_NOTICE_DISMISSED = 'emdash:legacy-msi-notice-dismissed:v1';

export function LegacyMsiNotice() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (localStorage.getItem(LEGACY_MSI_NOTICE_DISMISSED) === 'true') return;
    let active = true;
    void getHostClient()
      .then(async (client) => {
        if ((await client.getPlatform()) !== 'win32') return false;
        return client.checkLegacyMsiInstall();
      })
      .then((detected) => {
        if (active && detected) setVisible(true);
      })
      .catch(() => {
        // Registry access is best effort. A failed read must never show a warning.
      });
    return () => {
      active = false;
    };
  }, []);

  if (!visible) return null;

  return (
    <div className="shrink-0 px-3 pt-3">
      <Alert.Root
        status="warning"
        onDismiss={() => {
          localStorage.setItem(LEGACY_MSI_NOTICE_DISMISSED, 'true');
          setVisible(false);
        }}
      >
        <Alert.Title>Legacy Windows installer detected</Alert.Title>
        <Alert.Description>
          Do not uninstall the older {PRODUCT_NAME} version shown as a .msi entry in Windows Settings
          › Apps because it shares this install folder. If it was already removed, re-run{' '}
          {ARTIFACT_PREFIX}-x64.exe to restore {PRODUCT_NAME} without touching your projects, chats,
          or settings.
        </Alert.Description>
      </Alert.Root>
    </div>
  );
}
