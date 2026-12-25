/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useAppForm } from './use-app-form';

afterEach(cleanup);

function Harness({ orientation }: { orientation: 'horizontal' | 'vertical' }) {
  const form = useAppForm({ defaultValues: { name: '' } });
  return (
    <form.AppField
      name="name"
      validators={{ onBlur: ({ value }) => (value ? undefined : 'Required') }}
    >
      {(field) => <field.TextField label="Name" orientation={orientation} />}
    </form.AppField>
  );
}

it.each(['horizontal', 'vertical'] as const)(
  '%s field shows validation errors',
  async (orientation) => {
    render(<Harness orientation={orientation} />);
    expect(screen.queryByText('Required')).toBeNull();
    fireEvent.blur(screen.getByRole('textbox', { name: 'Name' }));
    expect(await screen.findByText('Required')).toBeTruthy();
  }
);
