import { Toaster } from '@emdash/ui/react/primitives';
import { LeftSidebar } from '@core/features/workbench/browser/sidebar/left-sidebar';
import { WindowScope } from '@core/features/workbench/browser/window-scope';
import {
  useWorkspaceSlots,
  useWorkspaceViewParams,
} from '@core/primitives/navigation/browser/navigation-hooks';
import { useTheme } from '@core/primitives/theme/browser';
import { BrowserShortcutForwarding } from '@renderer/lib/keybindings/browser-shortcut-forwarding';
import { KeybindingDispatcherMount } from '@renderer/lib/keybindings/keybinding-dispatcher-mount';
import { WorkspaceContentLayout, WorkspaceLayout } from '@renderer/lib/layout/workspace-layout';
import { LegacyMsiNotice } from './legacy-msi-notice';

export function Workspace() {
  useTheme();
  const { WrapView, TitlebarSlot, MainPanel } = useWorkspaceSlots();
  const { params } = useWorkspaceViewParams();

  return (
    <WindowScope>
      <BrowserShortcutForwarding />
      <KeybindingDispatcherMount />
      <div className="flex h-full min-h-0 flex-col">
        <LegacyMsiNotice />
        <div className="min-h-0 flex-1">
          <WorkspaceLayout
            leftSidebar={<LeftSidebar />}
            mainContent={
              <WrapView {...params}>
                <WorkspaceContentLayout titlebarSlot={<TitlebarSlot />} mainPanel={<MainPanel />} />
              </WrapView>
            }
          />
        </div>
      </div>
      <Toaster />
    </WindowScope>
  );
}
