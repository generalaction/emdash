import { normalizeExclusionPatterns } from '@emdash/core/primitives/exclusion-policy/api';
import { SettingsCard } from '@emdash/ui/react/patterns';
import { Field, Input, Separator, Switch, Textarea, toast } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import { detectPlatformContext } from '@core/primitives/keybindings/api';
import { getMachinesStore } from '../../contributions/app-stores';
import { useHostSettings } from '../use-host-settings';

type TextField = 'shellSetup' | 'worktreeRoot' | 'watcherExclude';

/**
 * Per-host defaults (host-settings runtime): shellSetup, worktree root, tmux, and
 * watcher exclusions, plus the desktop-side "Sync local settings" toggle for
 * remote machines. Text fields commit on blur; switches commit immediately.
 * External edits to the host's settings file stream in through the live model
 * while a field has no draft: one starts on typing and ends when it is saved, so
 * text whose save failed stays. Key the card by machine, or drafts would follow
 * the user to another one.
 */
export const HostSettingsCard = observer(function HostSettingsCard({
  machineId,
  enabled = true,
}: {
  machineId?: string;
  enabled?: boolean;
}) {
  const { settings, parseError, isLoading, update } = useHostSettings(machineId, enabled);
  const machinesStore = getMachinesStore();
  const machine = machineId
    ? machinesStore.connections.find((connection) => connection.id === machineId)
    : undefined;
  const syncLocalSettings = machine?.syncLocalSettings ?? false;
  const tmuxSupported = machineId !== undefined || detectPlatformContext().os !== 'windows';
  const [drafts, setDrafts] = useState<Partial<Record<TextField, string>>>({});
  const stored: Record<TextField, string> = {
    shellSetup: settings?.shellSetup ?? '',
    worktreeRoot: settings?.worktreeRoot ?? '',
    watcherExclude: settings?.watcherExclude?.join('\n') ?? '',
  };
  const textOf = (field: TextField) => drafts[field] ?? stored[field];
  const setDraft = (field: TextField, value: string) =>
    setDrafts((current) => ({ ...current, [field]: value }));
  /** Ends a draft unless the user typed something else meanwhile. */
  const endDraft = (field: TextField, value: string) =>
    setDrafts((current) =>
      current[field] === value ? { ...current, [field]: undefined } : current
    );

  const commit = async (patch: Parameters<typeof update>[0]): Promise<boolean> => {
    try {
      await update(patch);
      return true;
    } catch (error) {
      toast.error('Failed to save host settings', {
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const commitText = async (field: 'shellSetup' | 'worktreeRoot', value: string) => {
    const trimmed = value.trim();
    if (trimmed === stored[field] || (await commit({ [field]: trimmed || null }))) {
      endDraft(field, value);
    }
  };

  const commitWatcherExclude = async (value: string) => {
    const normalized = normalizeExclusionPatterns(value.split(/\r?\n/u));
    // Empty clears back to "unset" so the host falls back to the default excludes.
    const patch = { watcherExclude: normalized.length > 0 ? normalized : null };
    if (normalized.join('\n') === stored.watcherExclude || (await commit(patch))) {
      endDraft('watcherExclude', value);
    }
  };

  const toggleSyncLocalSettings = async (checked: boolean) => {
    if (!machineId) return;
    try {
      await machinesStore.setSyncLocalSettings(machineId, checked);
    } catch (error) {
      toast.error('Failed to update sync setting', {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const disabled = isLoading || settings === undefined;

  return (
    <SettingsCard>
      <Field.Root>
        <Field.Label>Host defaults</Field.Label>
        <Field.Description>
          Machine-level defaults applied to workspaces on this host. Stored in the host&apos;s
          emdash data directory; edits made to the file directly show up here live.
        </Field.Description>
      </Field.Root>
      <div className="mt-4 flex flex-col gap-4">
        {parseError ? (
          <div className="text-sm text-foreground-error">
            The host settings file could not be parsed; defaults are in effect until it is fixed.
          </div>
        ) : null}

        <Field.Root>
          <Field.Label>Shell setup</Field.Label>
          <Field.Description className="text-foreground-muted">
            Shell commands prepended to every lifecycle script and terminal session on this host
            (nvm, mise, …). A workspace&apos;s .emdash.json shellSetup overrides this.
          </Field.Description>
          <Textarea
            placeholder={'nvm use\nsource .envrc'}
            value={textOf('shellSetup')}
            disabled={disabled}
            onChange={(event) => setDraft('shellSetup', event.target.value)}
            onBlur={(event) => void commitText('shellSetup', event.target.value)}
          />
        </Field.Root>

        <Separator />

        <Field.Root>
          <Field.Label>Worktree root</Field.Label>
          <Field.Description className="text-foreground-muted">
            Default directory new worktrees are created under on this host. A relative path like
            .worktrees is resolved inside each project. Project settings can override it per
            project.
          </Field.Description>
          <Input
            placeholder="~/emdash/worktrees"
            value={textOf('worktreeRoot')}
            disabled={disabled}
            onChange={(event) => setDraft('worktreeRoot', event.target.value)}
            onBlur={(event) => void commitText('worktreeRoot', event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
          />
        </Field.Root>

        <Separator />

        <Field.Root orientation="horizontal">
          <div className="flex flex-1 flex-col gap-1">
            <Field.Label>Enable tmux by default</Field.Label>
            <Field.Description className="text-foreground-muted">
              Default tmux preference for sessions on this host. Project settings can override it
              per project.
            </Field.Description>
          </div>
          <Switch
            checked={tmuxSupported ? (settings?.tmux ?? false) : false}
            disabled={disabled || !tmuxSupported}
            onCheckedChange={(checked) => void commit({ tmux: checked })}
          />
          {!tmuxSupported ? (
            <div className="text-sm text-foreground-muted">
              tmux is unavailable for Windows sessions. Your stored preference is preserved.
            </div>
          ) : null}
        </Field.Root>

        {machineId ? (
          <>
            <Separator />

            <Field.Root orientation="horizontal">
              <div className="flex flex-1 flex-col gap-1">
                <Field.Label>Sync local settings</Field.Label>
                <Field.Description className="text-foreground-muted">
                  Mirror this machine&apos;s local settings to this host (currently watcher
                  exclusions). While on, the host&apos;s values follow this machine&apos;s; the last
                  synced values remain when turned off.
                </Field.Description>
              </div>
              <Switch
                checked={syncLocalSettings}
                disabled={disabled || machine === undefined}
                onCheckedChange={(checked) => void toggleSyncLocalSettings(checked)}
              />
            </Field.Root>

            <Separator />

            <Field.Root>
              <Field.Label>Watcher exclusions</Field.Label>
              <Field.Description className="text-foreground-muted">
                {syncLocalSettings
                  ? 'Synced from this machine\u2019s local settings. '
                  : 'Folders the file watcher skips on this host for the editor, Git status, and workspace tracking, one pattern per line. Leave empty to use the default exclusions; watching dependency or build folders can use tens of thousands of native watches. '}
                Changes apply the next time the workspace server restarts.
              </Field.Description>
              <Textarea
                placeholder="One pattern per line (defaults apply when empty)"
                rows={4}
                spellCheck={false}
                className="font-mono text-xs"
                value={syncLocalSettings ? stored.watcherExclude : textOf('watcherExclude')}
                disabled={disabled}
                readOnly={syncLocalSettings}
                onChange={(event) => {
                  if (!syncLocalSettings) setDraft('watcherExclude', event.target.value);
                }}
                onBlur={(event) => {
                  if (!syncLocalSettings) void commitWatcherExclude(event.target.value);
                }}
              />
            </Field.Root>
          </>
        ) : null}
      </div>
    </SettingsCard>
  );
});
