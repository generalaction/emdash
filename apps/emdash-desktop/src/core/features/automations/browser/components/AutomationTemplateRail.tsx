import type { BuiltinAutomationTemplate } from '../automation-template';
import { AutomationTemplateCard } from './AutomationTemplateCard';

interface AutomationTemplateRailProps {
  templates: BuiltinAutomationTemplate[];
  onSelect: (template: BuiltinAutomationTemplate) => void;
}

export function AutomationTemplateRail({ templates, onSelect }: AutomationTemplateRailProps) {
  return (
    <div className="flex gap-2 overflow-x-auto p-4 pt-0">
      {templates.map((template) => (
        <div key={template.id} className="w-56 shrink-0">
          <AutomationTemplateCard template={template} onSelect={onSelect} compact />
        </div>
      ))}
    </div>
  );
}
