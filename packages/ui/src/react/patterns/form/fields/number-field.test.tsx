/** @vitest-environment jsdom */
import { useStore } from '@tanstack/react-form';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useAppForm } from '../use-app-form';

afterEach(cleanup);

let current: { port: number | undefined };

function Harness() {
  const form = useAppForm({ defaultValues: { port: 22 as number | undefined } });
  current = useStore(form.store, (state) => state.values);
  return <form.AppField name="port">{(field) => <field.NumberField label="Port" />}</form.AppField>;
}

it('clearing the field stores undefined', () => {
  render(<Harness />);
  const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Port' });
  fireEvent.change(input, { target: { value: '5' } });
  expect(current.port).toBe(5);
  fireEvent.change(input, { target: { value: '' } });
  expect(current.port).toBeUndefined();
  expect(input.value).toBe('');
});
