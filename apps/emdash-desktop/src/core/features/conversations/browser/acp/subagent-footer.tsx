import { formatElapsed, subagentPresentation } from '@emdash/chat-ui';
import {
  providerChoices,
  type SessionConfigState,
  type TranscriptSubagent,
} from '@emdash/core/runtimes/acp/api/client';
import { ComposerSurface } from '@emdash/ui/react/components';
import { useEffect, useState } from 'react';

/** The display name of the selected choice of a config select, e.g. "Haiku 5.5". */
export function selectedChoiceName(
  config: SessionConfigState | null,
  category: string
): string | undefined {
  const option = config?.options?.find((item) => item.category === category);
  if (!option || option.type !== 'select') return undefined;
  const choice = providerChoices(option).find((item) => item.value === option.currentValue);
  if (!choice) return undefined;
  // "Default (recommended)" says less than the model it stands for.
  if (option.currentValue === 'default' && choice.description) return choice.description;
  return choice.name;
}

/** "Running · 12s", "Completed in 35s", "Failed after 35s", … */
export function subagentStatusText(info: TranscriptSubagent | null, now: number): string | null {
  if (!info) return null;
  const presentation = subagentPresentation(info);
  const elapsed = formatElapsed(
    (presentation.working ? now : (info.endedAt ?? now)) - info.startedAt
  );
  // A replayed subagent's times are when it was replayed, not how long it ran.
  if (info.replayed)
    return presentation.label === 'Unknown' ? 'Status unknown' : presentation.label;
  if (presentation.working) return `${presentation.label} · ${elapsed}`;
  switch (presentation.label) {
    case 'Completed':
      return `Completed in ${elapsed}`;
    case 'Unknown':
      return 'Status unknown';
    default:
      return `${presentation.label} after ${elapsed}`;
  }
}

/** The composer's place in a subagent tab: who ran it, with what, and for how long. */
export function SubagentFooter({
  iconSrc,
  config,
  info,
}: {
  iconSrc: string | undefined;
  config: SessionConfigState | null;
  info: TranscriptSubagent | null;
}) {
  const working = info ? subagentPresentation(info).working : false;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [working]);

  const model = selectedChoiceName(config, 'model');
  const effort = selectedChoiceName(config, 'thought_level');
  const status = subagentStatusText(info, working ? now : Date.now());
  const parts = [model ?? info?.title ?? 'Subagent', effort, status].filter(
    (part): part is string => Boolean(part)
  );
  return (
    <ComposerSurface data-subagent-footer>
      <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-sm">
        {iconSrc ? (
          <img src={iconSrc} alt="" className="size-4 shrink-0" draggable={false} />
        ) : null}
        {parts.map((part, index) => (
          <span
            key={part}
            className={index === 0 ? 'truncate text-foreground' : 'shrink-0 text-foreground-muted'}
          >
            {index > 0 ? <span className="mr-2 text-foreground-passive">·</span> : null}
            {part}
          </span>
        ))}
      </div>
    </ComposerSurface>
  );
}
