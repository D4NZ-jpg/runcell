'use client';

import { AccountsRequestError, type Account } from '@runcell/accounts/react';
import { useState } from 'react';
import { Modal } from './Modal';

export interface RemoveAccountDialogProps {
  account: Account;
  /** Rejects with status 409 while runs use the account. */
  onRemove: (confirm: string) => Promise<void>;
  onClose: () => void;
}

export function RemoveAccountDialog({
  account,
  onRemove,
  onClose,
}: RemoveAccountDialogProps) {
  const [confirm, setConfirm] = useState('');
  const [step, setStep] = useState<'editing' | 'saving' | 'failed' | 'in_use'>(
    'editing',
  );

  const submit = async () => {
    setStep('saving');
    try {
      await onRemove(confirm);
      onClose();
    } catch (error) {
      const isInUse =
        error instanceof AccountsRequestError && error.status === 409;
      setStep(isInUse ? 'in_use' : 'failed');
    }
  };

  return (
    <Modal title="Remove account" subtitle={account.name} onClose={onClose}>
      <form
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <p>
          This deletes the account and its login. To use it again, someone has
          to sign in again.
          {account.status !== 'disabled' &&
            ' Runs that use it now stop the removal: disable it first to remove it anyway.'}
        </p>
        <label>
          Type the name of the account to confirm
          <input
            required
            autoComplete="off"
            value={confirm}
            placeholder={account.name}
            onChange={event => {
              setConfirm(event.target.value);
            }}
          />
        </label>
        {step === 'failed' && (
          <p className="rc-warning" role="alert">
            The change was not confirmed. Try again.
          </p>
        )}
        {step === 'in_use' && (
          <p className="rc-warning" role="alert">
            Runs use this account. Disable it first, then remove it.
          </p>
        )}
        <footer>
          <button type="button" className="rc-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="rc-button"
            data-danger
            disabled={step === 'saving' || confirm !== account.name}
          >
            {step === 'saving' ? 'Removing…' : 'Remove'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
