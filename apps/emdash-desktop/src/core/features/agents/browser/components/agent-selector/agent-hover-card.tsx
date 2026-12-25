import type { PopoverRootChangeEventDetails } from '@base-ui/react/popover';
import type { AgentProviderId } from '@emdash/plugins/agents/types';
import {
  isEventInsideInteractiveLayer,
  Popover,
  type HoverCardController,
} from '@emdash/ui/react/primitives';
import React, { useCallback } from 'react';
import { AgentInfoCard } from '@core/features/agents/browser/components/agent-selector/agent-info-card';

interface AgentHoverCardProps {
  anchor: HTMLElement | null;
  controller: HoverCardController;
  connectionId?: string;
}

/** Single shared hover card anchored beside the combobox panel. */
export const AgentHoverCard: React.FC<AgentHoverCardProps> = ({
  anchor,
  controller,
  connectionId,
}) => {
  const { open, activeKey, popupHoverProps, handleOpenChange } = controller;

  const onOpenChange = useCallback(
    (next: boolean, eventDetails: PopoverRootChangeEventDetails) => {
      // Interactions with popups spawned from the card (install-method select) register
      // as outside presses on this popover; keep the card open for them.
      if (!next && isEventInsideInteractiveLayer(eventDetails.event, anchor)) {
        eventDetails.cancel();
        return;
      }
      handleOpenChange(next);
    },
    [anchor, handleOpenChange]
  );

  if (!anchor || !activeKey) return null;

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Content
        // The shared controller and dismissal check find the card by this attribute.
        data-hover-card=""
        anchor={anchor}
        side="right"
        align="start"
        sideOffset={8}
        initialFocus={false}
        finalFocus={false}
        className="w-auto p-0 text-foreground"
        onMouseEnter={popupHoverProps.onMouseEnter}
        onMouseLeave={popupHoverProps.onMouseLeave}
      >
        <AgentInfoCard id={activeKey as AgentProviderId} connectionId={connectionId} />
      </Popover.Content>
    </Popover.Root>
  );
};
