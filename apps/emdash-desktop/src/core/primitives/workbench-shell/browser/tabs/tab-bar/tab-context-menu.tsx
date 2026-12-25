import { ContextMenu } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import type { ReactNode } from 'react';
import { BoundShortcut } from '@core/primitives/keybindings/browser/shortcut';
import type { TabHost } from '@core/primitives/workbench-shell/browser/tabs/core/tab-host';
import type {
  ResolvedTab,
  TabViewContext,
} from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import type { TabCommand } from './tab-commands';

/**
 * Generic context menu wrapper for any tab kind.
 *
 * Provides engine built-in commands (Keep Open, Close Tab, Close Other Tabs) and
 * appends optional kind-specific commands from `kindCommands`, separated by a divider.
 */
export const TabContextMenu = observer(function TabContextMenu({
  tab,
  host,
  ctx: _ctx,
  kindCommands = [],
  children,
}: {
  tab: ResolvedTab;
  host: TabHost;
  ctx: TabViewContext;
  kindCommands?: TabCommand[];
  children: ReactNode;
}) {
  const engineCommands: TabCommand[] = [
    ...(tab.isPreview
      ? [
          {
            id: 'engine:keep-open',
            label: 'Keep Open',
            run: () => host.pin(tab.tabId),
          },
        ]
      : []),
    {
      id: 'engine:close',
      label: 'Close Tab',
      run: () => host.requestCloseTab(tab.tabId),
    },
    {
      id: 'engine:close-others',
      label: 'Close Other Tabs',
      run: () => host.closeOthers(tab.tabId),
    },
  ];

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger className="flex h-full">{children}</ContextMenu.Trigger>
      <ContextMenu.Content finalFocus={false}>
        {engineCommands.map((cmd) => (
          <ContextMenu.Item key={cmd.id} onClick={() => void cmd.run()}>
            {cmd.label}
          </ContextMenu.Item>
        ))}
        {kindCommands.length > 0 && <ContextMenu.Separator />}
        {kindCommands.map((cmd) => (
          <ContextMenu.Item key={cmd.id} onClick={() => void cmd.run()}>
            {cmd.icon ? <cmd.icon className="size-4" /> : null}
            {cmd.label}
            {cmd.shortcut ? (
              <BoundShortcut command={cmd.shortcut.commandId} className="ml-auto" />
            ) : null}
          </ContextMenu.Item>
        ))}
      </ContextMenu.Content>
    </ContextMenu.Root>
  );
});
