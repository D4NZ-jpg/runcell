'use client';

import type { Account } from '@runcell/accounts/react';
import { useState } from 'react';
import { Modal } from './Modal';

export interface RenameAccountDialogProps {
  account: Account;
  onRename: (name: string) => Promise<void>;
  onClose: () => void;
}

export function RenameAccountDialog({
  account,
  onRename,
  onClose,
}: RenameAccountDialogProps) {
  const [name, setName] = useState(account.name);
  const [step, setStep] = useState<'editing' | 'saving' | 'failed'>('editing');

  const submit = async () => {
    setStep('saving');
    try {
      await onRename(name.trim());
      onClose();
    } catch {
      setStep('failed');
    }
  };

  return (
    <Modal title="Rename account" subtitle={account.name} onClose={onClose}>
      <form
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          Name
          <input
            required
            pattern=".*\S.*"
            maxLength={100}
            value={name}
            onChange={event => {
              setName(event.target.value);
            }}
          />
        </label>
        {step === 'failed' && (
          <p className="rc-warning" role="alert">
            The change was not confirmed. Try again.
          </p>
        )}
        <footer>
          <button type="button" className="rc-button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="rc-button"
            data-primary
            disabled={step === 'saving'}
          >
            {step === 'saving' ? 'Renaming…' : 'Rename'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
