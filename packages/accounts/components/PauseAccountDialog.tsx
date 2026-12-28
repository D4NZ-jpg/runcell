'use client';

import type { Account } from '@runcell/accounts/react';
import { useState } from 'react';
import { Modal } from './Modal';

const HOUR_MS = 3_600_000;

const DURATIONS: { label: string; ms: number }[] = [
  { label: '1 hour', ms: HOUR_MS },
  { label: '6 hours', ms: 6 * HOUR_MS },
  { label: '1 day', ms: 24 * HOUR_MS },
  { label: '1 week', ms: 7 * 24 * HOUR_MS },
];

export interface PauseAccountDialogProps {
  account: Account;
  onPause: (until: Date) => Promise<void>;
  onClose: () => void;
}

export function PauseAccountDialog({
  account,
  onPause,
  onClose,
}: PauseAccountDialogProps) {
  const [index, setIndex] = useState(0);
  const [step, setStep] = useState<'editing' | 'saving' | 'failed'>('editing');

  const submit = async () => {
    setStep('saving');
    try {
      await onPause(new Date(Date.now() + (DURATIONS[index]?.ms ?? HOUR_MS)));
      onClose();
    } catch {
      setStep('failed');
    }
  };

  return (
    <Modal title="Pause account" subtitle={account.name} onClose={onClose}>
      <form
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <p>
          New runs do not use it until then. Runs in progress finish. Resume it
          from the menu to end the pause early.
        </p>
        <label>
          For
          <select
            value={index}
            onChange={event => {
              setIndex(Number(event.target.value));
            }}
          >
            {DURATIONS.map(({ label }, option) => (
              <option key={label} value={option}>
                {label}
              </option>
            ))}
          </select>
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
            {step === 'saving' ? 'Pausing…' : 'Pause'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
