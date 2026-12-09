import {
  providerConfigOptionSchema,
  type ProviderConfigOption,
} from '@emdash/core/runtimes/acp/api/client';
import '@emdash/ui/style.css';
import { Zap } from 'lucide-react';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { AcpModelPicker } from '@core/features/conversations/browser/acp/acp-model-picker';
import '@renderer/index.css';

const model = {
  id: 'model',
  category: 'model',
  name: 'Model',
  type: 'select',
  currentValue: 'default',
  options: [
    { value: 'default', name: 'Default (recommended)', description: 'Opus 5.5' },
    { value: 'fable', name: 'Fable 5.2' },
  ],
} satisfies ProviderConfigOption;
const effort = {
  id: 'effort',
  category: 'thought_level',
  name: 'Effort',
  type: 'select',
  currentValue: 'xhigh',
  options: [
    { value: 'high', name: 'High' },
    { value: 'xhigh', name: 'Xhigh' },
  ],
} satisfies ProviderConfigOption;
const ultracode = {
  id: 'ultracode',
  category: 'model_config',
  name: 'Ultracode',
  type: 'boolean',
  currentValue: false,
} satisfies ProviderConfigOption;

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  container = document.createElement('div');
  container.style.cssText = 'position:fixed;bottom:16px;left:16px';
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('selects the highlighted choice with arrows and Enter before typing', async () => {
  const change = vi.fn();
  await act(async () =>
    root.render(<AcpModelPicker options={[model, effort]} onChange={change} />)
  );
  const trigger = page.getByRole('button', { name: 'Default (recommended) Extra High' });
  const press = (keys: string) => act(async () => userEvent.keyboard(keys));
  trigger.element().focus();
  await press('{Enter}');
  const search = page.getByRole('combobox', { name: 'Search models' });
  await expect.element(search).toHaveFocus();
  await press('{ArrowDown}{ArrowUp}{ArrowDown}');
  const highlighted = page.getByRole('option', { name: 'Fable 5.2' });
  if (!highlighted.element().hasAttribute('data-highlighted')) await press('{ArrowDown}');
  await expect.element(highlighted).toHaveAttribute('data-highlighted');
  await press('{Enter}');
  expect(change).toHaveBeenLastCalledWith('model', 'fable');
  await press('{Tab}');
  await expect.element(page.getByRole('radio', { name: 'Extra High' })).toHaveFocus();
  await press('{Shift>}{Tab}{/Shift}');
  await expect.element(search).toHaveFocus();
  await act(async () => search.fill('opus'));
  await press('{Escape}');
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it('keeps the picker open and follows confirmed Claude settings after a keyboard model choice', async () => {
  await page.viewport(360, 650);
  const change = vi.fn();
  const fast = {
    id: 'fast',
    category: 'speed',
    name: 'Fast mode',
    type: 'boolean',
    currentValue: true,
  } satisfies ProviderConfigOption;
  const render = (options: ProviderConfigOption[]) =>
    act(async () =>
      root.render(<AcpModelPicker options={options} onChange={change} providerName="Claude" />)
    );
  await render([model, effort, ultracode, fast]);

  const trigger = page.getByRole('button', { name: 'Default (recommended) Extra High' });
  await expect.element(trigger).toHaveAttribute('aria-description', 'Claude, Fast');
  await expect.element(trigger).toHaveAttribute('title', 'Claude · Default (recommended)');
  expect(trigger.element().querySelectorAll('svg.lucide-zap')).toHaveLength(1);
  await act(async () => trigger.click());
  const picker = page.getByRole('dialog', { name: 'Model settings' });
  const search = picker.getByRole('combobox', { name: 'Search models' });
  await expect.element(search).toHaveFocus();
  await expect.element(search).toHaveValue('');
  await expect
    .poll(() => picker.element().getBoundingClientRect().bottom)
    .toBeLessThan(trigger.element().getBoundingClientRect().top);
  expect(picker.element().getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
  const selectedModel = picker.getByRole('option', { name: 'Default (recommended)' });
  await expect.element(selectedModel).toHaveAttribute('aria-selected', 'true');
  const searchFrame = search.element().closest('[data-slot="input-group"]');
  expect(searchFrame).not.toBeNull();
  const searchBounds = searchFrame?.getBoundingClientRect();
  const modelBounds = selectedModel.element().getBoundingClientRect();
  expect(searchBounds?.left).toBeCloseTo(modelBounds.left);
  expect(searchBounds?.right).toBeCloseTo(modelBounds.right);

  const selectedEffort = picker.getByRole('radio', { name: 'Extra High' });
  await expect.element(selectedEffort).toHaveAttribute('aria-checked', 'true');
  const modelCheck = selectedModel.element().querySelector('svg.lucide-check');
  const effortCheck = selectedEffort.element().querySelector('svg.lucide-check');
  expect(modelCheck).not.toBeNull();
  expect(effortCheck).not.toBeNull();
  expect(modelCheck?.getAttribute('stroke-width')).toBe(effortCheck?.getAttribute('stroke-width'));
  expect(modelCheck?.getBoundingClientRect().width).toBeCloseTo(
    effortCheck?.getBoundingClientRect().width ?? 0
  );
  expect(getComputedStyle(selectedEffort.element()).backgroundColor).toBe('rgba(0, 0, 0, 0)');

  await act(async () => picker.getByRole('button', { name: 'Ultracode' }).click());
  expect(change).toHaveBeenLastCalledWith('ultracode', true);
  await expect
    .element(picker.getByRole('button', { name: 'Fast mode' }))
    .toHaveAttribute('aria-pressed', 'true');
  await act(async () => search.fill('no matching model'));
  await expect.element(picker.getByText('No matching models')).toBeVisible();
  await act(async () => search.fill('opus'));
  await expect.element(picker.getByRole('option', { name: 'Default (recommended)' })).toBeVisible();
  await expect.element(selectedModel).toHaveAttribute('title', 'Opus 5.5');
  await expect.element(selectedModel).toHaveAccessibleDescription('Opus 5.5');
  expect(selectedModel.element().textContent).toBe('Default (recommended)');
  await act(async () => search.fill('fable'));
  await act(async () => userEvent.keyboard('{Enter}'));
  expect(change).toHaveBeenLastCalledWith('model', 'fable');
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect
    .element(picker.getByRole('option', { name: 'Default (recommended)' }))
    .toHaveAttribute('aria-selected', 'true');

  await render([
    { ...model, currentValue: 'fable' },
    { ...effort, currentValue: 'high' },
  ]);
  await expect
    .element(picker.getByRole('option', { name: 'Fable 5.2' }))
    .toHaveAttribute('aria-selected', 'true');
  await expect
    .element(picker.getByRole('radio', { name: 'High', exact: true }))
    .toHaveAttribute('aria-checked', 'true');
  await expect.element(picker.getByRole('button', { name: 'Fast mode' })).not.toBeInTheDocument();
  await expect.element(picker.getByRole('button', { name: 'Ultracode' })).not.toBeInTheDocument();
  const updatedTrigger = page.getByRole('button', { name: 'Fable 5.2 High' });
  expect(updatedTrigger.element().querySelectorAll('svg.lucide-zap')).toHaveLength(0);
  await act(async () => userEvent.keyboard('{Escape}'));
  await expect.element(picker).not.toBeInTheDocument();
  await expect.element(updatedTrigger).toHaveFocus();
});

it('keeps Fast and Workspace access in one footer row with direct option menus', async () => {
  await page.viewport(560, 720);
  const change = vi.fn();
  const options: ProviderConfigOption[] = [
    { ...model, currentValue: 'sol', options: [{ value: 'sol', name: '6.2 Sol' }] },
    { ...effort, id: 'reasoning_effort', name: 'Reasoning effort' },
    { id: 'fast-mode', category: 'speed', name: 'Fast mode', type: 'boolean', currentValue: false },
    {
      id: 'mode',
      category: 'mode',
      name: 'Mode',
      type: 'select',
      currentValue: 'workspace-write',
      options: [
        { value: 'workspace-write', name: 'Workspace access' },
        {
          value: 'full-access',
          name: 'Full access',
          description: 'Unrestricted file and network access',
        },
      ],
    },
    {
      id: 'collaboration_mode',
      category: 'collaboration_mode',
      name: 'Collaboration mode',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan', description: 'Plan before making changes' },
      ],
    },
    {
      id: 'provider-option',
      name: 'Execution',
      type: 'select',
      currentValue: 'custom',
      options: [
        {
          group: 'other',
          name: 'Advanced',
          options: [{ value: 'custom', name: 'Custom', description: 'Provider choice' }],
        },
      ],
    },
    { id: 'other-boolean', name: 'Detailed updates', type: 'boolean', currentValue: false },
  ];
  await act(async () => root.render(<AcpModelPicker options={options} onChange={change} />));
  await act(async () => page.getByRole('button', { name: '6.2 Sol Extra High' }).click());
  await expect.element(page.getByRole('radiogroup', { name: 'Reasoning effort' })).toBeVisible();
  await expect.element(page.getByText('Reasoning effort', { exact: true })).not.toBeInTheDocument();
  await act(async () => {
    page.getByRole('radio', { name: 'Extra High' }).element().focus();
    await userEvent.keyboard('{ArrowUp}');
  });
  await expect.element(page.getByRole('radio', { name: 'High', exact: true })).toHaveFocus();
  expect(change).toHaveBeenLastCalledWith('reasoning_effort', 'high');
  const fast = page.getByRole('button', { name: 'Fast mode' });
  const access = page.getByRole('combobox', { name: 'Access mode' });
  await expect.element(access).toHaveTextContent('Workspace access');
  const fastBounds = fast.element().getBoundingClientRect();
  const accessBounds = access.element().getBoundingClientRect();
  expect(fastBounds.top + fastBounds.height / 2).toBeCloseTo(
    accessBounds.top + accessBounds.height / 2
  );
  const footer = fast.element().parentElement!;
  const footerBounds = footer.getBoundingClientRect();
  const footerStyle = getComputedStyle(footer);
  const popup = page.getByRole('dialog', { name: 'Model settings' }).element();
  const popupBounds = popup.getBoundingClientRect();
  const popupStyle = getComputedStyle(popup);
  expect(fastBounds.left).toBeCloseTo(footerBounds.left + parseFloat(footerStyle.paddingLeft), 0);
  expect(accessBounds.right).toBeCloseTo(
    footerBounds.right - parseFloat(footerStyle.paddingRight),
    0
  );
  expect(footerBounds.left).toBeCloseTo(
    popupBounds.left + parseFloat(popupStyle.borderLeftWidth),
    0
  );
  expect(footerBounds.right).toBeCloseTo(
    popupBounds.right - parseFloat(popupStyle.borderRightWidth),
    0
  );
  await expect.element(fast).toHaveAttribute('aria-pressed', 'false');
  await act(async () => fast.click());
  expect(change).toHaveBeenLastCalledWith('fast-mode', true);
  await expect.element(fast).toHaveAttribute('aria-pressed', 'false');
  await act(async () =>
    root.render(
      <AcpModelPicker
        options={options.map((option) =>
          option.id === 'fast-mode' ? { ...option, type: 'boolean', currentValue: true } : option
        )}
        onChange={change}
      />
    )
  );
  await expect.element(fast).toHaveAttribute('aria-pressed', 'true');
  await act(async () => fast.click());
  expect(change).toHaveBeenLastCalledWith('fast-mode', false);
  await expect.element(page.getByText('Ultrafast')).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'More options' })).not.toBeInTheDocument();
  await act(async () => access.click());
  await act(async () => userEvent.keyboard('{ArrowDown}'));
  const fullAccess = page.getByRole('option', { name: 'Full access' });
  await expect.element(fullAccess.getByText('Unrestricted file and network access')).toBeVisible();
  await act(async () => fullAccess.click());
  expect(change).toHaveBeenLastCalledWith('mode', 'full-access');
  await act(async () => page.getByRole('switch', { name: 'Detailed updates' }).click());
  expect(change).toHaveBeenLastCalledWith('other-boolean', true);
  await act(async () => page.getByRole('combobox', { name: 'Collaboration mode' }).click());
  const plan = page.getByRole('option', { name: 'Plan', exact: true });
  await expect.element(plan).toHaveAttribute('title', 'Plan before making changes');
  await expect.element(plan).toHaveAccessibleDescription('Plan before making changes');
  expect(plan.element().textContent).toBe('Plan');
  await act(async () => plan.click());
  expect(change).toHaveBeenLastCalledWith('collaboration_mode', 'plan');
  await act(async () => page.getByRole('combobox', { name: 'Execution' }).click());
  await expect
    .element(page.getByRole('group', { name: 'Advanced' }).getByRole('option', { name: 'Custom' }))
    .toHaveAttribute('aria-description', 'Provider choice');
});

it('puts legacy on/off Ultracode in the footer and passes its original values through', async () => {
  const change = vi.fn();
  const legacy: ProviderConfigOption = {
    ...ultracode,
    type: 'select',
    currentValue: 'on',
    options: [
      { value: 'on', name: 'On' },
      { value: 'off', name: 'Off' },
    ],
  };
  await act(async () =>
    root.render(<AcpModelPicker options={[model, legacy]} cachedValues={{ model: 'default' }} />)
  );
  const trigger = page.getByRole('button', { name: 'Default (recommended)' });
  expect(trigger.element().getAttribute('aria-description')).toBeNull();
  await act(async () => trigger.click());
  const button = page.getByRole('button', { name: 'Ultracode' });
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  await expect.element(button).toBeDisabled();
  await act(async () =>
    root.render(<AcpModelPicker options={[model, legacy]} onChange={change} />)
  );
  await expect.element(trigger).toHaveAttribute('aria-description', 'Ultracode');
  await expect.element(button).toHaveAttribute('aria-pressed', 'true');
  const footer = button.element().parentElement!;
  expect(button.element().getBoundingClientRect().left).toBeCloseTo(
    footer.getBoundingClientRect().left + parseFloat(getComputedStyle(footer).paddingLeft),
    0
  );
  await act(async () => button.click());
  expect(change).toHaveBeenLastCalledWith('ultracode', 'off');
});

it('explains unavailable speed on keyboard focus without enabling the toggle', async () => {
  const reason = 'Fast mode is unavailable for this account';
  const fast = { ...ultracode, id: 'fast', name: 'Fast mode', description: reason };
  await act(async () => root.render(<AcpModelPicker options={[model, fast]} />));
  await act(async () => page.getByRole('button', { name: 'Default (recommended)' }).click());
  await expect.element(page.getByRole('combobox', { name: 'Search models' })).toHaveFocus();
  await act(async () => userEvent.keyboard('{Tab}'));
  await expect.element(page.getByRole('tooltip')).toHaveTextContent(reason);
  expect(document.activeElement).toHaveAccessibleDescription(reason);
  const toggle = page.getByRole('button', { name: 'Fast mode' });
  await expect.element(toggle).toBeDisabled();
  await act(async () => userEvent.keyboard('{Enter}'));
  await expect.element(toggle).toHaveAttribute('aria-pressed', 'false');
});

it('renders grouped models and exactly the advertised speed choices with opaque values', async () => {
  const change = vi.fn();
  const options: ProviderConfigOption[] = [
    {
      ...model,
      options: [{ group: 'main', name: 'Recommended', options: model.options }],
    },
    {
      id: 'performance',
      category: 'speed',
      name: 'Speed',
      type: 'select',
      currentValue: 'turbo',
      options: [
        { value: 'balanced', name: 'Standard' },
        { value: 'turbo', name: 'Ultrafast' },
      ],
    },
  ];
  await act(async () =>
    root.render(
      <AcpModelPicker
        options={options}
        onChange={change}
        providerIcon={<Zap data-test-provider-icon />}
      />
    )
  );
  const trigger = page.getByRole('button', { name: 'Default (recommended)' });
  await expect.element(trigger).toHaveAttribute('aria-description', 'Ultrafast');
  expect(trigger.element().querySelector('[data-test-provider-icon]')).not.toBeNull();
  expect(
    trigger.element().querySelectorAll('svg.lucide-zap:not([data-test-provider-icon])')
  ).toHaveLength(2);
  await act(async () => trigger.click());
  await expect
    .element(
      page.getByRole('group', { name: 'Recommended' }).getByRole('option', { name: 'Fable 5.2' })
    )
    .toBeVisible();
  const speed = page.getByRole('group', { name: 'Speed' });
  await expect
    .element(speed.getByRole('button', { name: 'Ultrafast' }))
    .toHaveAttribute('aria-pressed', 'true');
  expect(speed.getByRole('button').elements()).toHaveLength(2);
  await act(async () => speed.getByRole('button', { name: 'Standard' }).click());
  expect(change).toHaveBeenLastCalledWith('performance', 'balanced');
  await act(async () => page.getByRole('option', { name: 'Default (recommended)' }).click());
  expect(change).toHaveBeenLastCalledWith('model', 'default');
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'true');
});

it('allows model list wheel scrolling to continue into the picker on short screens', async () => {
  await page.viewport(700, 500);
  container.style.left = '240px';
  const options = Array.from({ length: 15 }, (_, i) => ({
    name: `Model ${i + 1}`,
    value: String(i + 1),
  }));
  await act(async () =>
    root.render(
      <AcpModelPicker
        options={[{ ...model, options, currentValue: '1' }, effort, ultracode]}
        onChange={vi.fn()}
      />
    )
  );
  await act(async () => page.getByRole('button', { name: 'Model 1 Extra High' }).click());
  const list = page.getByRole('listbox', { name: 'Model' }).element();
  const viewport = list.closest('.scroll-fade__viewport')!;
  expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
  expect(getComputedStyle(viewport).overscrollBehaviorY).toBe('auto');
  const picker = page.getByRole('dialog', { name: 'Model settings' }).element();
  const pickerBody = picker.querySelector('.overflow-y-auto')!;
  expect(getComputedStyle(pickerBody).overflowY).toBe('auto');
});

it('preserves order and filtering across mixed grouped and ungrouped choices', async () => {
  const mixed = providerConfigOptionSchema.parse({
    ...model,
    options: [
      model.options[0],
      { group: 'more', name: 'More', options: [model.options[1]] },
      { value: 'extra', name: 'Extra' },
    ],
  });
  const change = vi.fn();
  await act(async () => root.render(<AcpModelPicker options={[mixed]} onChange={change} />));
  await act(async () => page.getByRole('button', { name: 'Default (recommended)' }).click());
  expect(
    page
      .getByRole('option')
      .elements()
      .map((el) => el.getAttribute('aria-label'))
  ).toEqual(['Default (recommended)', 'Fable 5.2', 'Extra']);
  await expect
    .element(page.getByRole('group', { name: 'More' }).getByText('Fable 5.2'))
    .toBeVisible();
  await act(async () => page.getByRole('combobox', { name: 'Search models' }).fill('extra'));
  await act(async () => userEvent.keyboard('{Enter}'));
  expect(change).toHaveBeenLastCalledWith('model', 'extra');
});

it('distinguishes an empty group from a search with no matches', async () => {
  const empty = { ...model, options: [{ group: 'main', name: 'Main', options: [] }] };
  await act(async () => root.render(<AcpModelPicker options={[empty]} onChange={vi.fn()} />));
  await act(async () => page.getByRole('button', { name: 'Model settings' }).click());
  await expect.element(page.getByText('No models available')).toBeVisible();
});

it('explains empty settings on hover and enables the picker when choices arrive', async () => {
  const render = (options: ProviderConfigOption[], loading = false) =>
    act(async () => root.render(<AcpModelPicker options={options} loading={loading} />));
  await render([], true);
  const empty = page.getByRole('group', { name: 'Model settings' });
  await act(async () => empty.hover());
  const hint = page.getByRole('tooltip');
  await expect.element(hint).toHaveTextContent('Loading model settings');
  await render([]);
  await expect.element(hint).toHaveTextContent('No model settings available');
  await render([model]);
  await expect.element(page.getByRole('button', { name: 'Default (recommended)' })).toBeEnabled();
});

it('truncates a long choice name without clipping the effort', async () => {
  const name = 'Anthropic/Claude Sonnet 4.5 (latest) with extended context';
  const long = { ...model, options: [{ value: 'default', name }] };
  await act(async () => root.render(<AcpModelPicker options={[long, effort]} />));
  const trigger = page.getByRole('button', { name: `${name} Extra High` });
  const label = trigger.getByText(name).element();
  expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
  const level = trigger.getByText('Extra High').element().getBoundingClientRect();
  expect(level.left).toBeGreaterThanOrEqual(label.getBoundingClientRect().right);
  expect(level.right).toBeLessThanOrEqual(trigger.element().getBoundingClientRect().right);
});

it('labels an effort-only picker with its current setting', async () => {
  await act(async () => root.render(<AcpModelPicker options={[effort]} />));
  await expect.element(page.getByRole('button', { name: 'Extra High', exact: true })).toBeVisible();
});

it('tabs through settings to Send without cycling back into the picker', async () => {
  const collaboration = {
    ...model,
    id: 'collaboration_mode',
    category: 'collaboration_mode',
    name: 'Collaboration mode',
  };
  const access = { ...model, id: 'mode', category: 'mode' };
  const fast = { ...ultracode, id: 'fast', name: 'Fast mode' };
  await act(async () =>
    root.render(
      <>
        <AcpModelPicker
          options={[model, effort, collaboration, fast, ultracode, access]}
          onChange={vi.fn()}
        />
        <button>Send</button>
        <button>Next</button>
      </>
    )
  );
  await act(async () =>
    page.getByRole('button', { name: 'Default (recommended) Extra High' }).click()
  );
  for (const control of [
    page.getByRole('radio', { name: 'Extra High' }),
    page.getByRole('combobox', { name: 'Collaboration mode' }),
    page.getByRole('button', { name: 'Fast mode' }),
    page.getByRole('button', { name: 'Ultracode' }),
    page.getByRole('combobox', { name: 'Access mode' }),
    page.getByRole('button', { name: 'Send' }),
  ]) {
    await act(async () => userEvent.keyboard('{Tab}'));
    await expect.element(control).toHaveFocus();
  }
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  await act(async () => userEvent.keyboard('{Tab}'));
  await expect.element(page.getByRole('button', { name: 'Next' })).toHaveFocus();
});

it('names provider-defined speed toggles and announces opaque active tiers', async () => {
  const speed = { ...model, id: 'performance', name: 'Priority processing', category: 'speed' };
  const change = vi.fn();
  const render = (currentValue: string, options: { name: string; value: string }[]) =>
    act(async () =>
      root.render(
        <AcpModelPicker options={[model, { ...speed, currentValue, options }]} onChange={change} />
      )
    );
  await render('on', [
    { name: 'On', value: 'on' },
    { name: 'Off', value: 'off' },
  ]);
  const trigger = page.getByRole('button', { name: 'Default (recommended)' });
  await expect.element(trigger).toHaveAccessibleDescription('Priority processing');
  await act(async () => trigger.click());
  await act(async () => page.getByRole('button', { name: 'Priority processing' }).click());
  expect(change).toHaveBeenLastCalledWith('performance', 'off');
  await render('tier2', [
    { name: 'Standard', value: 'tier1' },
    { name: 'Priority', value: 'tier2' },
  ]);
  await expect.element(trigger).toHaveAccessibleDescription('Priority');
});

it.each(['top', 'bottom'] as const)(
  'fits nested choices at the %s right edge of a narrow window',
  async (edge) => {
    await page.viewport(320, 560);
    container.style.cssText = `position:fixed;right:2px;${edge}:2px`;
    const collaboration = {
      ...model,
      id: 'collaboration_mode',
      category: 'collaboration_mode',
      name: 'Collaboration mode',
      currentValue: 'plan',
      options: [{ value: 'plan', name: 'Plan' }],
    };
    await act(async () =>
      root.render(<AcpModelPicker options={[model, collaboration]} onChange={vi.fn()} />)
    );
    await act(async () => page.getByRole('button', { name: 'Default (recommended)' }).click());
    const select = page.getByRole('combobox', { name: 'Collaboration mode' });
    await act(async () => select.click());
    const popup = page
      .getByRole('option', { name: 'Plan' })
      .element()
      .closest('[data-slot="select-content"]')!;
    await expect
      .poll(() => {
        const { left, top, right, bottom } = popup.getBoundingClientRect();
        return left >= 0 && top >= 0 && right <= window.innerWidth && bottom <= window.innerHeight;
      })
      .toBe(true);
    await act(async () => userEvent.keyboard('{Escape}'));
    await expect.element(select).toHaveFocus();
    await expect.element(page.getByRole('dialog')).toBeVisible();
  }
);

it('keeps effort rows left-aligned and avoids rendering long descriptions inline outside Access mode', async () => {
  const longAgentDescription =
    'Use this agent when a major project step has been completed. Examples: <example>Context: huge prompt text</example>';
  const agentOption: ProviderConfigOption = {
    id: 'agent',
    name: 'Agent',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'reviewer', name: 'superpowers:code-reviewer', description: longAgentDescription },
    ],
  };
  await act(async () =>
    root.render(<AcpModelPicker options={[model, effort, agentOption]} onChange={vi.fn()} />)
  );
  await act(async () =>
    page.getByRole('button', { name: 'Default (recommended) Extra High' }).click()
  );

  // Effort labels without descriptions must remain left-aligned (not centered inside ghost buttons).
  const effortRow = page.getByRole('radio', { name: 'High', exact: true }).element();
  const effortLabel = effortRow.querySelector('span')!;
  expect(
    effortLabel.getBoundingClientRect().left - effortRow.getBoundingClientRect().left
  ).toBeLessThan(20);

  // Nested non-access select options expose long descriptions via title/aria-description, not inline text.
  await act(async () => page.getByRole('combobox', { name: 'Agent' }).click());
  const reviewer = page.getByRole('option', { name: 'superpowers:code-reviewer' });
  await expect.element(reviewer).toHaveAttribute('title', longAgentDescription);
  await expect.element(reviewer).toHaveAccessibleDescription(longAgentDescription);
  expect(reviewer.element().textContent).toBe('superpowers:code-reviewer');
});
