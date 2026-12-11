import { Button, DropdownMenu, MicroLabel, Tooltip } from '@emdash/ui/react/primitives';
import { ChevronsDownUp, ChevronsUpDown, FolderPlus, FolderTree, ListFilter } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { BoundShortcut } from '@core/primitives/keybindings/browser/shortcut';

export const ProjectsGroupLabel = observer(function ProjectsGroupLabel() {
  const openAddProjectModal = useOpenModal('addProjectModal');
  const openGroupNameModal = useOpenModal('projectGroupNameModal');
  const sidebar = getSidebarStore();
  const hasOpenItems = sidebar.hasOpenItems;
  const toggleAllLabel = hasOpenItems ? 'Collapse All' : 'Expand All';

  return (
    <div className="flex h-[40px] items-center justify-between pr-2.5 pl-5">
      <MicroLabel className="font-medium text-foreground-tertiary-passive">Projects</MicroLabel>
      <div className="flex items-center gap-1">
        <DropdownMenu.Root>
          <Tooltip.Root>
            <DropdownMenu.Trigger
              render={
                <Tooltip.Trigger
                  render={
                    <Button type="button" variant="ghost" size="xs" icon aria-label="Sort projects">
                      <ListFilter />
                    </Button>
                  }
                />
              }
            />
            <Tooltip.Content>Sort by</Tooltip.Content>
          </Tooltip.Root>
          <DropdownMenu.Content className="min-w-48">
            <DropdownMenu.Group>
              <DropdownMenu.Label>Sort by</DropdownMenu.Label>
              <DropdownMenu.RadioGroup value={getSidebarStore().taskSortBy}>
                <DropdownMenu.RadioItem
                  value="created-at"
                  onClick={() => getSidebarStore().applySort('created-at')}
                >
                  Created at
                </DropdownMenu.RadioItem>
                <DropdownMenu.RadioItem
                  value="updated-at"
                  onClick={() => getSidebarStore().applySort('updated-at')}
                >
                  Last used
                </DropdownMenu.RadioItem>
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Group>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                icon
                onClick={() => (hasOpenItems ? sidebar.collapseAll() : sidebar.expandAll())}
                aria-label={toggleAllLabel}
              >
                {hasOpenItems ? <ChevronsDownUp /> : <ChevronsUpDown />}
              </Button>
            }
          />
          <Tooltip.Content>{toggleAllLabel}</Tooltip.Content>
        </Tooltip.Root>
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                icon
                onClick={() => void openGroupNameModal({ mode: 'create', after: null })}
                aria-label="New Group"
              >
                <FolderTree />
              </Button>
            }
          />
          <Tooltip.Content>New Group</Tooltip.Content>
        </Tooltip.Root>
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                icon
                onClick={() => void openAddProjectModal({})}
                aria-label="Add Project"
              >
                <FolderPlus />
              </Button>
            }
          />
          <Tooltip.Content>
            Add Project
            <BoundShortcut command="app.newProject" variant="keycaps" />
          </Tooltip.Content>
        </Tooltip.Root>
      </div>
    </div>
  );
});
