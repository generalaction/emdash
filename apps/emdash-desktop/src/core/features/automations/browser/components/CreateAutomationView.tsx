import {
  Button,
  Collapsible,
  Field,
  Input,
  Label,
  Sheet,
  useToast,
} from '@emdash/ui/react/primitives';
import { CheckCircle2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import type { Automation } from '@core/primitives/automations/api';
import { assertValidCronTrigger } from '@core/primitives/automations/api';
import { ConfirmButton } from '@core/primitives/keybindings/browser/confirm-button';
import { useLocalStorage } from '@core/primitives/react-hooks/browser/useLocalStorage';
import { formatAutomationError } from '../automation-run-format';
import type { BuiltinAutomationTemplate } from '../automation-template';
import { emptyStateAutomationTemplates } from '../builtin-catalog';
import { useAutomationTargetAvailability, useCreateAutomation } from '../use-automations';
import { useAutomationFormState } from '../useAutomationFormState';
import { AutomationSettingsFields } from './AutomationSettingsFields';
import { AutomationTemplateRail } from './AutomationTemplateRail';
import { SheetHeader } from './sheet-header';

const TEMPLATE_SECTION_COLLAPSED_KEY = 'emdash-automation-template-section-collapsed';

export interface CreateAutomationViewProps {
  onClose: () => void;
  onSaved?: (automation: Automation) => void;
  initialTemplate?: BuiltinAutomationTemplate;
}

export const CreateAutomationView = observer(function CreateAutomationView({
  onClose,
  onSaved,
  initialTemplate,
}: CreateAutomationViewProps) {
  const formState = useAutomationFormState(undefined, initialTemplate);
  const {
    name,
    setName,
    effectiveProjectId,
    provider,
    canSave,
    saveBlockedReason,
    triggerConfig,
    applyTemplate,
    buildTaskConfig,
  } = formState;

  const [error, setError] = useState<string | null>(null);
  const [cronError, setCronError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [templatesCollapsed, setTemplatesCollapsed] = useLocalStorage(
    TEMPLATE_SECTION_COLLAPSED_KEY,
    false
  );

  const create = useCreateAutomation();
  const availability = useAutomationTargetAvailability(effectiveProjectId);
  const runtimeAvailable = availability.data?.available === true;
  const canCreate = canSave && runtimeAvailable;
  const { toast } = useToast();
  const isPending = isSaving || create.isPending;

  async function handleSave() {
    if (!effectiveProjectId || !provider || !canCreate || isPending) return;
    setError(null);
    const taskConfig = buildTaskConfig(effectiveProjectId);
    if (!taskConfig) return;
    try {
      assertValidCronTrigger(triggerConfig);
    } catch (validationError) {
      setCronError(formatAutomationError(validationError));
      return;
    }
    setCronError(null);
    const conversationConfig = formState.buildConversationConfig();
    if (!conversationConfig) return;
    setIsSaving(true);
    try {
      await formState.initialConversation.flushSettings();
      const trimmedName = name.trim();
      const saved = await create.mutateAsync({
        name: trimmedName,
        triggerConfig,
        conversationConfig,
        taskConfig,
        projectId: effectiveProjectId,
      });
      toast('Automation created', {
        description: `"${saved.name}" is ready to go.`,
        icon: <CheckCircle2 className="size-4 text-emerald-500" aria-hidden="true" />,
      });
      onSaved?.(saved);
    } catch (saveError) {
      setError(formatAutomationError(saveError));
    } finally {
      setIsSaving(false);
    }
  }

  function handleTemplateSelect(template: BuiltinAutomationTemplate) {
    applyTemplate(template);
    setError(null);
    setCronError(null);
  }

  return (
    <div className="flex h-full flex-col">
      <SheetHeader title="Create automation" onClose={onClose} />
      <div className="flex-1 overflow-y-auto">
        <div className="flex flex-col gap-4 px-4">
          <Field.Root>
            <Label>Name</Label>
            <Input
              bare
              autoFocus={name.trim().length === 0}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Daily Pull Request Review"
              className="h-9 px-0 text-lg!"
            />
          </Field.Root>
          <AutomationSettingsFields
            state={formState}
            cronError={cronError}
            onCronExprChange={(expr) => formState.setCronExpr(expr)}
            onCronErrorClear={() => setCronError(null)}
            error={error}
          />
          {availability.data?.available === false && effectiveProjectId && (
            <p className="rounded-md bg-background-warning px-3 py-2 text-xs text-foreground-warning">
              {availability.data.reason}
            </p>
          )}
        </div>
      </div>
      <Collapsible.Root
        open={!templatesCollapsed}
        onOpenChange={(open) => setTemplatesCollapsed(!open)}
        className="border-t border-border bg-background"
      >
        {/* The whole row is the trigger; the primitive owns the trailing chevron. */}
        <Collapsible.Trigger className="h-auto rounded-none px-4 py-3">
          Use a template
        </Collapsible.Trigger>
        <Collapsible.Panel className="h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-200 ease-out">
          <AutomationTemplateRail
            templates={emptyStateAutomationTemplates}
            onSelect={handleTemplateSelect}
            compact
          />
        </Collapsible.Panel>
      </Collapsible.Root>
      <Sheet.Footer className="flex flex-row items-center justify-end gap-2">
        {saveBlockedReason && (
          <span role="status" className="mr-auto font-sans text-xs text-foreground-destructive">
            {saveBlockedReason}
          </span>
        )}
        <Button variant="secondary" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <ConfirmButton
          variant="primary"
          size="sm"
          onClick={() => {
            void handleSave();
          }}
          disabled={!canCreate || isPending}
          title={saveBlockedReason}
          aria-label={saveBlockedReason ? `Create. ${saveBlockedReason}` : undefined}
        >
          {isPending ? 'Saving…' : 'Create'}
        </ConfirmButton>
      </Sheet.Footer>
    </div>
  );
});
