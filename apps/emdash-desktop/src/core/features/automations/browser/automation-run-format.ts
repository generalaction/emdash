import type {
  AutomationRunError,
  AutomationRunTriggerKind,
} from '@emdash/core/runtimes/automations/api';

export function formatRunError(error: AutomationRunError | null): string {
  if (!error) return 'Unknown error';
  if (error.code === 'deadline_exceeded') {
    return 'Skipped because it waited in the queue for too long';
  }
  if (error.code === 'manually_stopped') return 'Manually stopped';
  if (error.step === 'provision_workspace') {
    return error.message ?? 'Could not prepare the automation workspace';
  }
  if (error.step === 'start_session') {
    return error.message ?? 'Could not start the agent session';
  }
  return error.message ?? `${error.step}:${error.code}`;
}

export function formatRunTriggerKindLabel(kind: AutomationRunTriggerKind): string {
  switch (kind) {
    case 'cron':
      return 'Triggered by schedule';
    case 'manual':
      return 'Triggered manually';
  }
}

/** Main-process messages are ready to show. `cron_invalid` is thrown by the local schedule check. */
export function formatAutomationError(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : null;
  if (!message) return 'Something went wrong';
  return message === 'cron_invalid' ? 'Enter a valid schedule' : message;
}
