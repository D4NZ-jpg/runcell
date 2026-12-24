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
    <Modal title={`Disable ${account.name}`} onClose={onClose}>
      <form
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <p>New runs stop using this account until someone enables it.</p>
        <label>
          Reason
          <input
            required
            pattern=".*\S.*"
            maxLength={200}
            value={reason}
            onChange={event => {
              setReason(event.target.value);
            }}
          />
        </label>
        {step === 'failed' && (
          <p role="alert">The change was not confirmed. Try again.</p>
        )}
        <div className="rc-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" data-primary disabled={step === 'saving'}>
            Disable
          </button>
        </div>
      </form>
    </Modal>
  );
}
