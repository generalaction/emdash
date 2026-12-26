import { Tooltip } from '@emdash/ui/react/primitives';
import { Info } from 'lucide-react';

export function InfoTooltip({ children }: { children: React.ReactNode }) {
  return (
    <Tooltip.Provider>
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <button
              type="button"
              className="text-foreground-muted hover:text-foreground"
              aria-label="More information"
            >
              <Info className="size-3.5" aria-hidden="true" />
            </button>
          }
        />
        <Tooltip.Content side="top" className="max-w-[260px] text-xs">
          {children}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}
