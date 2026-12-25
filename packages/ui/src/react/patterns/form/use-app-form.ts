import { createFormHook } from '@tanstack/react-form';
import { NumberField } from './fields/number-field';
import { SwitchField } from './fields/switch-field';
import { TextField } from './fields/text-field';
import { fieldContext, formContext } from './form-context';

export const { useAppForm, withForm } = createFormHook({
  fieldContext,
  formContext,
  fieldComponents: {
    TextField,
    NumberField,
    SwitchField,
  },
  formComponents: {},
});
