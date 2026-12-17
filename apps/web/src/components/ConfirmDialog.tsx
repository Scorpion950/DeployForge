import { useRef } from 'react';
import { Dialog } from './ui/Dialog';
import { Button } from './ui/Primitives';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  isBusy?: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  isBusy = false,
  errorMessage,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog
      open={open}
      title={title}
      description={description}
      onClose={onCancel}
      closeDisabled={isBusy}
      initialFocusRef={cancelRef}
      maxWidthClassName="max-w-md"
    >
      {errorMessage ? (
        <p role="alert" className="text-sm font-medium text-danger">
          {errorMessage}
        </p>
      ) : null}

      <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          ref={cancelRef}
          variant="secondary"
          onClick={onCancel}
          disabled={isBusy}
        >
          Cancel
        </Button>
        <Button variant="danger" onClick={onConfirm} disabled={isBusy}>
          {isBusy ? 'Processing...' : confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
