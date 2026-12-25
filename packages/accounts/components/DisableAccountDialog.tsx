'use client';

import type { Account } from '@runcell/accounts/react';
import { useState } from 'react';
import { Modal } from './Modal';

export interface DisableAccountDialogProps {
  account: Account;
  onDisable: (reason: string) => Promise<void>;
  onClose: () => void;
}

export function DisableAccountDialog({
  account,
  onDisable,
  onClose,
}: DisableAccountDialogProps) {
  const [reason, setReason] = useState('');
  const [step, setStep] = useState<'editing' | 'saving' | 'failed'>('editing');

  const submit = async () => {
    setStep('saving');
    try {
      await onDisable(reason.trim());
      onClose();
    } catch {
      setStep('failed');
    }
  };

  return (
    <Modal title="Disable account" subtitle={account.name} onClose={onClose}>
      <form
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <p>New runs stop using it. Runs in progress finish.</p>
        <label>
          Reason
          <input
            required
            pattern=".*\S.*"
            maxLength={200}
            value={reason}
            placeholder="Shown to your team in the list"
            onChange={event => {
              setReason(event.target.value);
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
            data-danger
            disabled={step === 'saving'}
          >
            {step === 'saving' ? 'Disabling…' : 'Disable'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
