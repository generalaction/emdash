import { useAdoptAutomationRun, useAutomationTargetAvailability } from './use-automations';

export function useAutomationRunActions(automationId: string, projectId: string | null) {
  const adopt = useAdoptAutomationRun();
  const availability = useAutomationTargetAvailability(projectId ?? undefined);
  return {
    adoptRun: (runId: string) => adopt.mutateAsync({ automationId, runId }),
    isAdopting: adopt.isPending,
    runtimeAvailable: availability.data?.available === true,
  };
}
