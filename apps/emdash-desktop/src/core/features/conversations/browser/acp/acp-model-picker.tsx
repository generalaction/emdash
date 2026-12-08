import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import {
  acceptsProviderValue,
  providerChoices,
  type ProviderConfigOption,
  type ProviderOptionValues,
} from '@emdash/core/runtimes/acp/api/client';
import {
  Button,
  Combobox,
  Popover,
  Select,
  Switch,
  Toggle,
  ToggleGroup,
  Tooltip,
} from '@emdash/ui/react/primitives';
import { Check, ChevronDown, Search, ShieldCheck, Workflow, Zap } from 'lucide-react';
import {
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { cn } from '@core/primitives/styling/browser/cn';

type SelectOption = Extract<ProviderConfigOption, { type: 'select' }>;
type BooleanOption = Extract<ProviderConfigOption, { type: 'boolean' }>;
type Choice = ReturnType<typeof providerChoices>[number];

type ChangeOption = (id: string, value: string | boolean) => void;

function isFastOption(option: ProviderConfigOption) {
  return option.id === 'fast' || option.id === 'fast-mode';
}

function isSpeedOption(option: ProviderConfigOption) {
  return option.category === 'speed' || isFastOption(option);
}

function isOnOffOption(option: ProviderConfigOption) {
  if (option.type !== 'select') return false;
  const choices = providerChoices(option);
  return choices.length === 2 && choices.every(({ value }) => value === 'on' || value === 'off');
}

function speedTrait(option: ProviderConfigOption, value: string | boolean | undefined) {
  const choice = providerChoices(option).find((item) => item.value === value);
  const labels = choice ? [choice.name, choice.value] : [];
  if (value === true || value === 'on') labels.push(option.name, option.id);
  const speeds = labels.map((label) => label.toLowerCase().replace(/[-_\s]/g, ''));
  if (speeds.includes('ultrafast') || speeds.includes('ultrafastmode'))
    return { marks: 2, label: 'Ultrafast' };
  if (speeds.includes('fast') || speeds.includes('fastmode')) return { marks: 1, label: 'Fast' };
  if (value === true || value === 'on') return { marks: 1, label: option.name };
  return { marks: 0, label: value !== 'off' ? choice?.name : undefined };
}

function effortName(choice: Choice) {
  return choice.value === 'xhigh' && choice.name.toLowerCase() === 'xhigh'
    ? 'Extra High'
    : choice.name;
}

function ChoiceLabel({ choice, name = choice.name }: { choice: Choice; name?: string }) {
  return (
    <span className="flex min-w-0 flex-col text-left">
      <span className="truncate">{name}</span>
      {choice.description && (
        <span className="text-xs whitespace-normal text-foreground-muted">
          {choice.description}
        </span>
      )}
    </span>
  );
}

function renderChoices(
  option: SelectOption,
  renderChoice: (choice: Choice) => ReactNode,
  renderGroup: (id: string, name: string, children: ReactNode) => ReactNode
) {
  return option.options.map((item) =>
    'group' in item
      ? renderGroup(item.group, item.name, item.options.map(renderChoice))
      : renderChoice(item)
  );
}

function SelectionCheck() {
  return (
    <Check
      aria-hidden="true"
      className="pointer-events-none size-3.5 shrink-0 text-foreground-muted"
      size={14}
      strokeWidth={1.5}
      absoluteStrokeWidth
    />
  );
}

function ModelChoices({
  option,
  selected,
  onChange,
  inputRef,
}: {
  option: SelectOption;
  selected: Choice | undefined;
  onChange?: ChangeOption;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const listId = useId();
  const [query, setQuery] = useState('');
  const choices = useMemo(() => providerChoices(option), [option]);
  const groups = useMemo(() => {
    if (!option.options.some((item) => 'group' in item)) return null;
    // Base UI expects either a flat list or a list of groups. Keep each run
    // of top-level choices in place without inventing a visible heading.
    const result: { key: string; name?: string; items: Choice[] }[] = [];
    for (const item of option.options) {
      if ('group' in item) {
        result.push({ key: `group:${item.group}`, name: item.name, items: item.options });
      } else {
        const last = result.at(-1);
        if (last && last.name === undefined) last.items.push(item);
        else result.push({ key: `choice:${item.value}`, items: [item] });
      }
    }
    return result;
  }, [option.options]);
  const renderItem = (choice: Choice) => (
    <Combobox.Item
      key={choice.value}
      value={choice}
      disabled={!onChange}
      showCheck={false}
      aria-label={choice.name}
      aria-description={choice.description ?? undefined}
    >
      <ChoiceLabel choice={choice} />
      {choice.value === selected?.value && (
        <span className="pointer-events-none absolute right-2 flex">
          <SelectionCheck />
        </span>
      )}
    </Combobox.Item>
  );

  return (
    <Combobox.Root<Choice>
      inline
      open
      items={groups ?? choices}
      value={selected ?? null}
      inputValue={query}
      onInputValueChange={(value, { reason }) => {
        if (reason === 'input-change' || reason === 'input-clear') setQuery(value);
      }}
      onValueChange={(choice) => {
        if (choice && onChange) {
          setQuery('');
          onChange(option.id, choice.value);
        }
      }}
      isItemEqualToValue={(choice, value) => choice.value === value.value}
      itemToStringLabel={(choice) => choice.name}
      itemToStringValue={(choice) => choice.value}
      filter={(choice, query) => {
        const search = query.trim().toLowerCase();
        return [choice.name, choice.value, choice.description].some((text) =>
          text?.toLowerCase().includes(search)
        );
      }}
      autoHighlight
    >
      <div style={{ paddingInline: 2 }}>
        <Combobox.Input
          className="border-b-0!"
          inputRef={inputRef}
          showTrigger={false}
          leftAddon={<Search aria-hidden="true" size={14} />}
          aria-label="Search models"
          aria-controls={listId}
          aria-expanded
          placeholder="Search models…"
        />
      </div>
      <div aria-hidden="true" className="-mx-1.5 border-b border-(--em-border-subtle)" />
      <Combobox.Empty style={{ display: 'contents' }}>
        <div className="px-2 py-2 text-xs text-foreground-muted">
          {choices.length ? 'No matching models' : 'No models available'}
        </div>
      </Combobox.Empty>
      <Combobox.List id={listId} aria-label={option.name} scrollChaining>
        {groups
          ? (group: (typeof groups)[number]) => (
              <Combobox.Group key={group.key} items={group.items}>
                {group.name && <Combobox.Label>{group.name}</Combobox.Label>}
                <Combobox.Collection>{renderItem}</Combobox.Collection>
              </Combobox.Group>
            )
          : renderItem}
      </Combobox.List>
    </Combobox.Root>
  );
}

function EffortChoices({
  option,
  value,
  onChange,
}: {
  option: SelectOption;
  value?: string | boolean;
  onChange?: ChangeOption;
}) {
  return (
    <RadioGroup
      className="px-2.5 @min-[25rem]:pl-2"
      aria-label={option.name}
      aria-description={option.description ?? undefined}
      value={typeof value === 'string' ? value : null}
      disabled={!onChange}
      onValueChange={(next) => {
        if (typeof next === 'string') onChange?.(option.id, next);
      }}
    >
      {renderChoices(
        option,
        (choice) => (
          <Radio.Root
            key={choice.value}
            value={choice.value}
            nativeButton
            render={<Button variant="ghost" size="sm" className="w-full justify-between px-2" />}
            aria-label={effortName(choice)}
            aria-description={choice.description ?? undefined}
            style={choice.description ? { height: 'auto' } : undefined}
          >
            <ChoiceLabel choice={choice} name={effortName(choice)} />
            {choice.value === value && <SelectionCheck />}
          </Radio.Root>
        ),
        (id, name, children) => (
          <div key={id} role="group" aria-label={name}>
            <div className="px-2 py-1 text-xs text-foreground-muted">{name}</div>
            {children}
          </div>
        )
      )}
    </RadioGroup>
  );
}

function OptionHint({
  option,
  disabled,
  children,
}: {
  option: ProviderConfigOption;
  disabled: boolean;
  children: ReactElement;
}) {
  if (!option.description) return children;
  return (
    <Tooltip.Root>
      {disabled ? (
        <Tooltip.Trigger
          render={<span role="group" tabIndex={0} />}
          aria-label={option.name}
          aria-disabled
          aria-description={option.description}
        >
          {children}
        </Tooltip.Trigger>
      ) : (
        <Tooltip.Trigger render={children} />
      )}
      <Tooltip.Content role="tooltip">{option.description}</Tooltip.Content>
    </Tooltip.Root>
  );
}

function SpeedChoices({
  option,
  value,
  onChange,
}: {
  option: SelectOption;
  value?: string | boolean;
  onChange?: ChangeOption;
}) {
  return (
    <ToggleGroup.Root
      aria-label={option.name}
      aria-description={option.description ?? undefined}
      value={typeof value === 'string' ? [value] : []}
      disabled={!onChange}
      className="min-w-0 flex-wrap"
      onValueChange={([nextValue]) => {
        if (nextValue !== undefined) onChange?.(option.id, nextValue);
      }}
    >
      {renderChoices(
        option,
        (choice) => (
          <OptionHint key={choice.value} option={option} disabled={!onChange}>
            <ToggleGroup.Item
              value={choice.value}
              size="xs"
              aria-label={choice.name}
              aria-description={choice.description ?? undefined}
              style={choice.description ? { height: 'auto' } : undefined}
            >
              <ChoiceLabel choice={choice} />
            </ToggleGroup.Item>
          </OptionHint>
        ),
        (id, name, children) => (
          <div key={id} role="group" aria-label={name}>
            <div className="px-2 py-1 text-xs text-foreground-muted">{name}</div>
            <div className="flex flex-wrap">{children}</div>
          </div>
        )
      )}
    </ToggleGroup.Root>
  );
}

function FooterToggle({
  option,
  value,
  onChange,
  icon,
}: {
  option: ProviderConfigOption;
  value?: string | boolean;
  onChange?: ChangeOption;
  icon: ReactNode;
}) {
  return (
    <OptionHint option={option} disabled={!onChange}>
      <Toggle
        size="xs"
        pressed={value === true || value === 'on'}
        disabled={!onChange}
        aria-description={option.description ?? undefined}
        onPressedChange={(pressed) =>
          onChange?.(option.id, option.type === 'boolean' ? pressed : pressed ? 'on' : 'off')
        }
      >
        {icon}
        {option.name}
      </Toggle>
    </OptionHint>
  );
}

function OptionSwitch({
  option,
  value,
  onChange,
}: {
  option: BooleanOption;
  value?: string | boolean;
  onChange?: ChangeOption;
}) {
  const labelId = useId();
  return (
    <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs">
      <span id={labelId}>{option.name}</span>
      <OptionHint option={option} disabled={!onChange}>
        <Switch
          aria-labelledby={labelId}
          aria-description={option.description ?? undefined}
          size="sm"
          checked={value === true}
          disabled={!onChange}
          onCheckedChange={(checked) => onChange?.(option.id, checked)}
        />
      </OptionHint>
    </div>
  );
}

function OptionSelect({
  option,
  value,
  onChange,
  access = false,
}: {
  option: SelectOption;
  value?: string | boolean;
  onChange?: ChangeOption;
  access?: boolean;
}) {
  const choices = providerChoices(option);
  const selected = choices.find((choice) => choice.value === value);
  return (
    <Select.Root
      value={selected?.value ?? null}
      disabled={!onChange || choices.length === 0}
      onValueChange={(next) => {
        if (next !== null) onChange?.(option.id, next);
      }}
    >
      <Select.Trigger
        size="xs"
        showChevron={false}
        className="max-w-full"
        style={{
          minWidth: 0,
          width: access ? undefined : '100%',
          height: access ? undefined : 'auto',
          marginInlineStart: access ? 'auto' : undefined,
        }}
        aria-label={access ? 'Access mode' : option.name}
        aria-description={option.description ?? undefined}
        title={selected?.description ?? option.description ?? selected?.name}
      >
        {access ? (
          <>
            <ShieldCheck aria-hidden="true" />
            <Select.Value className="min-w-0">
              <span className="truncate">{selected?.name ?? 'Access'}</span>
            </Select.Value>
          </>
        ) : (
          <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 py-1">
            <span className="max-w-full truncate text-foreground-muted">{option.name}</span>
            <Select.Value className="max-w-full min-w-0 text-foreground">
              <span className="truncate">{selected?.name ?? 'Choose'}</span>
            </Select.Value>
          </span>
        )}
        <ChevronDown
          aria-hidden="true"
          className="size-3 shrink-0 text-foreground-muted"
          size={12}
          strokeWidth={1.25}
          absoluteStrokeWidth
        />
      </Select.Trigger>
      <Select.Content
        side={access ? 'top' : 'bottom'}
        align={access ? 'end' : 'start'}
        width="content"
      >
        {renderChoices(
          option,
          (choice) => (
            <Select.Item
              key={choice.value}
              value={choice.value}
              aria-label={choice.name}
              aria-description={choice.description ?? undefined}
            >
              {choice.description ? (
                <span className="max-w-64 min-w-0">
                  <ChoiceLabel choice={choice} />
                </span>
              ) : (
                choice.name
              )}
            </Select.Item>
          ),
          (id, name, children) => (
            <Select.Group key={id}>
              <Select.Label>{name}</Select.Label>
              {children}
            </Select.Group>
          )
        )}
      </Select.Content>
    </Select.Root>
  );
}

export function AcpModelPicker({
  options,
  cachedValues,
  onChange,
  providerIcon,
  providerName,
  loading,
}: {
  options: ProviderConfigOption[];
  /** Present only until a confirmed session catalog is available. */
  cachedValues?: ProviderOptionValues;
  onChange?: ChangeOption;
  providerIcon?: ReactNode;
  providerName?: string;
  loading?: boolean;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const icon = providerIcon && (
    <span aria-hidden="true" className="flex shrink-0 items-center">
      {providerIcon}
    </span>
  );
  if (!options.length) {
    return (
      <Button
        variant="ghost"
        size="xs"
        disabled
        aria-description={loading ? 'Loading model settings' : 'No model settings available'}
      >
        {icon}
        Model settings
      </Button>
    );
  }

  const select = (category: string) =>
    options.find(
      (option): option is SelectOption => option.type === 'select' && option.category === category
    );
  const model = select('model');
  const effort = select('thought_level');
  const access = select('mode');
  const ultracode = options.find(
    (option) => option.id === 'ultracode' && (option.type === 'boolean' || isOnOffOption(option))
  );
  const remaining = options.filter(
    (option) => option !== model && option !== effort && option !== access && option !== ultracode
  );
  const speeds = remaining.filter(isSpeedOption);
  const additional = remaining.filter((option) => !isSpeedOption(option));
  const valueOf = (option: ProviderConfigOption) => {
    if (!cachedValues) return option.currentValue;
    const saved = cachedValues[option.id];
    if (saved !== undefined && acceptsProviderValue(option, saved)) return saved;
    if (option === ultracode) return undefined;
    if (option.type === 'boolean') return option.currentValue;
    // Older adapters expose these toggles as compatible on/off selects.
    if (isSpeedOption(option) && isOnOffOption(option)) {
      return option.currentValue;
    }
    return undefined;
  };
  const selectedChoice = (option: SelectOption | undefined) =>
    option && providerChoices(option).find((choice) => choice.value === valueOf(option));
  const selectedModel = selectedChoice(model);
  const effortChoice = selectedChoice(effort);
  const selectedEffort = effortChoice && effortName(effortChoice);
  const triggerLabel = selectedModel?.name ?? selectedEffort ?? 'Model settings';
  const ultracodeValue = ultracode && valueOf(ultracode);
  const ultracodeActive = ultracodeValue === true || ultracodeValue === 'on';
  const controlProps = <T extends ProviderConfigOption>(option: T) => ({
    option,
    value: valueOf(option),
    onChange,
  });
  const speedTraits = speeds.map((speed) => speedTrait(speed, valueOf(speed)));
  const marks = Math.max(0, ...speedTraits.map(({ marks }) => marks));
  const hasSettings = Boolean(effort || additional.length);
  const hasFooter = Boolean(ultracode || access || speeds.length);
  const activeTraits = [
    providerName,
    ...speedTraits.map(({ label }) => label),
    ultracodeActive ? 'Ultracode' : undefined,
  ]
    .filter(Boolean)
    .join(', ');
  const columns = model && hasSettings;

  return (
    <Popover.Root>
      <Popover.Trigger
        render={<Button variant="ghost" size="xs" className="max-w-56" />}
        aria-description={activeTraits || undefined}
        title={[providerName, triggerLabel].filter(Boolean).join(' · ')}
      >
        {icon}
        <span className="min-w-0 truncate">{triggerLabel}</span>
        {selectedModel && selectedEffort && (
          <span className="shrink-0 text-foreground-muted">{selectedEffort}</span>
        )}
        {marks > 0 && (
          <span aria-hidden="true" className="flex shrink-0 items-center text-foreground-muted">
            <Zap size={11} className="size-[11px]" fill="currentColor" />
            {marks === 2 && <Zap size={11} className="-ml-0.5 size-[11px]" fill="currentColor" />}
          </span>
        )}
        {ultracodeActive && (
          <Workflow size={11} className="shrink-0 text-foreground-muted" aria-hidden="true" />
        )}
      </Popover.Trigger>
      <Popover.Content
        side="top"
        align="start"
        aria-label="Model settings"
        initialFocus={model ? searchRef : undefined}
        style={{
          width: `min(${columns ? '32rem' : '19rem'}, var(--available-width))`,
          maxHeight: 'var(--available-height)',
          gap: 0,
          padding: 0,
        }}
      >
        <div className="@container min-h-0 overflow-y-auto">
          <div
            className={
              columns
                ? 'grid gap-y-1 @min-[25rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]'
                : undefined
            }
          >
            {model && (
              <div className="min-w-0 px-1.5 pt-1.5 pb-1">
                <ModelChoices
                  option={model}
                  selected={selectedModel}
                  onChange={onChange}
                  inputRef={searchRef}
                />
              </div>
            )}
            {hasSettings && (
              <div className="flex min-w-0 flex-col gap-1 pt-1.5 pb-1 @min-[25rem]:border-l @min-[25rem]:border-(--em-border-subtle)">
                {effort && <EffortChoices {...controlProps(effort)} />}
                {additional.length > 0 && (
                  <div
                    className={cn(
                      'px-2.5 @min-[25rem]:pl-2',
                      effort && 'border-t border-(--em-border-subtle) pt-1'
                    )}
                  >
                    {additional.map((option) =>
                      option.type === 'boolean' ? (
                        <OptionSwitch key={option.id} {...controlProps(option)} />
                      ) : (
                        <OptionSelect key={option.id} {...controlProps(option)} />
                      )
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        {hasFooter && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              flexShrink: 0,
              alignItems: 'center',
              gap: '0.25rem',
              borderTop: '1px solid var(--em-border-subtle)',
              padding: '0.25rem 0.375rem 0.375rem',
            }}
          >
            {speeds.map((option) =>
              option.type === 'boolean' || isOnOffOption(option) ? (
                <FooterToggle
                  key={option.id}
                  {...controlProps(option)}
                  icon={<Zap aria-hidden="true" />}
                />
              ) : (
                <SpeedChoices key={option.id} {...controlProps(option)} />
              )
            )}
            {ultracode && (
              <FooterToggle {...controlProps(ultracode)} icon={<Workflow aria-hidden="true" />} />
            )}
            {access && <OptionSelect {...controlProps(access)} access />}
          </div>
        )}
        {!onChange && (
          <div className="px-2 py-1 text-xs text-foreground-muted">
            Session settings are read-only.
          </div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
