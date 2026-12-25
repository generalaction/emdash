import { Box } from '@react/primitives/box';
import { Button } from '@react/primitives/button';
import { SeparatedList } from '@react/primitives/separated-list';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { cx } from '@styles/utilities/cx';
import { useState } from 'react';
import { useAppForm } from './use-app-form';
import * as s from '@react/story-layout.css';
import { card } from '@styles/recipes/card.css';

const meta: Meta = {
  title: 'Form/useAppForm',
  parameters: { layout: 'centered' },
};

export default meta;
type Story = StoryObj;

// ── Vertical form ─────────────────────────────────────────────────────────────

function VerticalFormDemo() {
  const [submitted, setSubmitted] = useState<Record<string, unknown> | null>(null);

  const form = useAppForm({
    defaultValues: {
      name: '',
      email: '',
      port: 22,
    },
    validators: {
      onSubmit: ({ value }) => {
        if (!value.name.trim()) {
          return { fields: { name: 'Name is required.' } };
        }
        if (!value.email.includes('@')) {
          return { fields: { email: 'Enter a valid email address.' } };
        }
        return undefined;
      },
    },
    onSubmit: ({ value }) => {
      setSubmitted(value);
    },
  });

  return (
    <Box display="flex" flexDirection="column" gap="4" className={s.w72}>
      {submitted && (
        <pre
          style={{
            fontSize: 'var(--em-text-xs)',
            background: 'var(--em-surface-hover)',
            padding: '0.5rem',
            borderRadius: 'var(--em-radius-md)',
          }}
        >
          {JSON.stringify(submitted, null, 2)}
        </pre>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <Box display="flex" flexDirection="column" gap="3">
          <form.AppField name="name">
            {(f) => <f.TextField label="Name" placeholder="My Server" />}
          </form.AppField>

          <form.AppField name="email">
            {(f) => <f.TextField label="Email" type="email" placeholder="you@example.com" />}
          </form.AppField>

          <form.AppField name="port">{(f) => <f.NumberField label="Port" />}</form.AppField>

          <Button type="submit" variant="primary">
            Save
          </Button>
        </Box>
      </form>
    </Box>
  );
}

export const VerticalForm: Story = {
  render: () => <VerticalFormDemo />,
};

// ── Invalid state ─────────────────────────────────────────────────────────────

function InvalidFormDemo() {
  const form = useAppForm({
    defaultValues: { name: '', email: 'bad-email' },
    validators: {
      onChange: ({ value }) => {
        const fields: Record<string, string> = {};
        if (!value.name.trim()) fields['name'] = 'Name is required.';
        if (!value.email.includes('@')) fields['email'] = 'Enter a valid email address.';
        return Object.keys(fields).length ? { fields } : undefined;
      },
    },
    onSubmit: () => {},
  });

  return (
    <Box className={s.w72}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <Box display="flex" flexDirection="column" gap="3">
          <form.AppField name="name">
            {(f) => <f.TextField label="Name" placeholder="Required" />}
          </form.AppField>
          <form.AppField name="email">
            {(f) => <f.TextField label="Email" type="email" placeholder="you@example.com" />}
          </form.AppField>
          <Button type="submit" variant="primary">
            Submit
          </Button>
        </Box>
      </form>
    </Box>
  );
}

export const InvalidState: Story = {
  render: () => <InvalidFormDemo />,
};

// ── Horizontal settings panel ─────────────────────────────────────────────────

function SettingsPanelDemo() {
  const form = useAppForm({
    defaultValues: {
      telemetry: true,
      betaFeatures: false,
      displayName: 'David',
    },
    onSubmit: () => {},
  });

  return (
    <div className={cx(s.w96, card({ level: 'elevated', padding: 'md' }), 'surface-elevated')}>
      <form onSubmit={(e) => e.preventDefault()}>
        <SeparatedList gap="0.75rem">
          <form.AppField name="telemetry">
            {(f) => (
              <f.SwitchField
                label="Send telemetry"
                description="Anonymous usage data helps us improve."
              />
            )}
          </form.AppField>

          <form.AppField name="betaFeatures">
            {(f) => (
              <f.SwitchField
                label="Beta features"
                description="Enable experimental functionality."
              />
            )}
          </form.AppField>

          <form.AppField name="displayName">
            {(f) => (
              <f.TextField
                orientation="horizontal"
                label="Display name"
                description="Shown in the title bar."
              />
            )}
          </form.AppField>
        </SeparatedList>
      </form>
    </div>
  );
}

export const SettingsPanel: Story = {
  render: () => <SettingsPanelDemo />,
};
