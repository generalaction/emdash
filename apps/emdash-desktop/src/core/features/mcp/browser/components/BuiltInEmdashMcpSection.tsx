import { SettingsCard, SettingsRow } from '@emdash/ui/react/patterns';
import { Button, SeparatedList, Switch } from '@emdash/ui/react/primitives';
import { Globe } from 'lucide-react';
import React from 'react';
import {
  DEFAULT_EMDASH_MCP_SETTINGS,
  MAX_ORCHESTRATION_DEPTH,
} from '@core/features/orchestration/api/settings';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';

const DEPTH_OPTIONS = Array.from({ length: MAX_ORCHESTRATION_DEPTH + 1 }, (_, index) => index);

type BuiltInEmdashMcpSectionProps = {
  search?: string;
};

export const BuiltInEmdashMcpSection: React.FC<BuiltInEmdashMcpSectionProps> = ({
  search = '',
}) => {
  const { value: settings, update, isLoading, isSaving } = useAppSettingsKey('emdashMcp');

  const query = search.trim().toLowerCase();
  if (
    query &&
    !'emdash built-in orchestration local mcp server'.includes(query) &&
    !'emdash'.includes(query) &&
    !'orchestration'.includes(query)
  ) {
    return null;
  }

  const effective = settings ?? DEFAULT_EMDASH_MCP_SETTINGS;
  const disabled = isLoading || isSaving;

  return (
    <section className="flex flex-col gap-3 pt-3">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-medium tracking-wide text-foreground-muted uppercase">
          Built-in
        </h2>
      </div>
      <SettingsCard>
        <SeparatedList gap="1rem" direction="column">
          <SettingsRow
            label={
              <span className="inline-flex items-center gap-2">
                <span>Emdash</span>
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-background-2 px-1.5 py-0.5 text-[10px] font-normal text-foreground-muted">
                  <Globe className="size-2.5" />
                  http
                </span>
                <span className="inline-flex shrink-0 items-center rounded bg-background-2 px-1.5 py-0.5 text-[10px] font-normal text-foreground-muted">
                  Built-in
                </span>
              </span>
            }
            description="Automatically expose Emdash's local loopback MCP server to ACP conversations with per-session auth."
            control={
              <Switch
                aria-label="Enable built-in Emdash MCP server"
                checked={effective.enabled}
                disabled={disabled}
                onCheckedChange={(checked) => update({ enabled: checked })}
              />
            }
          />
          {effective.enabled && (
            <>
              <SettingsRow
                label="Allow cross-project orchestration"
                description="Let agents inspect or start conversations in projects other than their current task."
                control={
                  <Switch
                    aria-label="Allow cross-project orchestration"
                    checked={effective.allowCrossProject}
                    disabled={disabled}
                    onCheckedChange={(checked) => update({ allowCrossProject: checked })}
                  />
                }
              />
              <SettingsRow
                label="Max autonomous nesting depth"
                description="Maximum depth for autonomous agent-to-agent chains. Sending a human message resets depth to 0."
                control={
                  <div
                    role="group"
                    aria-label="Max autonomous nesting depth"
                    className="inline-flex items-center gap-1"
                  >
                    {DEPTH_OPTIONS.map((depth) => {
                      const active = effective.maxDepth === depth;
                      return (
                        <Button
                          key={depth}
                          type="button"
                          size="sm"
                          variant={active ? 'primary' : 'ghost'}
                          disabled={disabled}
                          aria-pressed={active}
                          onClick={() => update({ maxDepth: depth })}
                          className="h-7 min-w-7 px-2 text-xs"
                        >
                          {depth}
                        </Button>
                      );
                    })}
                  </div>
                }
              />
            </>
          )}
        </SeparatedList>
      </SettingsCard>
    </section>
  );
};
