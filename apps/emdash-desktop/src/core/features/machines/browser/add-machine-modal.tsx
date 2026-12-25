import { Button, Dialog, ModalLayout } from '@emdash/ui/react/primitives';
import { useModalController } from '@core/manifests/browser/modal-api';
import { defineModal } from '@core/primitives/modals/react';
import type { SshConfig } from '@core/primitives/ssh/api';
import { MachineFormFields } from './machine-form';
import { MachineFormActions } from './machine-form-actions';
import { useMachineForm } from './use-machine-form';

export interface AddMachineModalProps {
  initialConfig?: SshConfig;
}

const MACHINE_MODAL_FORM_ID = 'add-ssh-conn-form';

export function AddMachineModal({ initialConfig }: AddMachineModalProps) {
  const modal = useModalController('addSshConnModal');
  const controller = useMachineForm({
    initialConfig,
    onSaved: (connectionId) => modal.complete({ connectionId }),
  });

  return (
    <ModalLayout
      header={
        <Dialog.Header className="w-full flex-row items-center justify-between gap-2">
          <Dialog.Title>
            {controller.isEditing ? 'Edit SSH Connection' : 'Add SSH Connection'}
          </Dialog.Title>
        </Dialog.Header>
      }
      footer={
        <Dialog.Footer>
          <MachineFormActions
            actions={controller.actions}
            resolution={controller.config.resolution}
            isEditing={controller.isEditing}
            formId={MACHINE_MODAL_FORM_ID}
            cancelAction={
              <Button
                type="button"
                variant="secondary"
                onClick={modal.dismiss}
                disabled={controller.isSaving}
              >
                Cancel
              </Button>
            }
          />
        </Dialog.Footer>
      }
    >
      <Dialog.Body className="max-h-[calc(100dvh-10rem)] overflow-y-auto">
        <MachineFormFields controller={controller} formId={MACHINE_MODAL_FORM_ID} />
      </Dialog.Body>
    </ModalLayout>
  );
}

export const addMachineModal = defineModal<{ connectionId: string }>()({
  id: 'addSshConnModal',
  component: AddMachineModal,
});
