import {
  useConnectAccount,
  type Account,
  type LoginFailure,
} from '@runcell/accounts/react';
import { useState } from 'react';
import { formatDate } from './format';
import { Modal } from './Modal';

const FAILURES: Record<LoginFailure, string> = {
  expired: 'The code expired before it was approved.',
  different_account:
    'That login belongs to a different account. Sign in with the original one.',
  already_added: 'That account is already in the list.',
  unknown: 'The login did not finish.',
};

export interface ConnectAccountDialogProps {
  endpoint: string;
  /** The account to reconnect. Leave out to add a new one. */
  account?: Account | undefined;
  onConnected: () => void;
  onClose: () => void;
}

export function ConnectAccountDialog({
  endpoint,
  account,
  onConnected,
  onClose,
}: ConnectAccountDialogProps) {
  const { cancel, start, state } = useConnectAccount({ endpoint, onConnected });
  const [name, setName] = useState('');
  const close = () => {
    cancel();
    onClose();
  };
  const begin = () => {
    const newName = name.trim();
    void start(
      account ? { accountId: account.id } : newName ? { name: newName } : {},
    );
  };

  return (
    <Modal
      title={account ? `Reconnect ${account.name}` : 'Add account'}
      onClose={close}
    >
      {state.step === 'idle' && (
        <form
          onSubmit={event => {
            event.preventDefault();
            begin();
          }}
        >
          {!account && (
            <label>
              Name (optional)
              <input
                value={name}
                maxLength={100}
                onChange={event => {
                  setName(event.target.value);
                }}
              />
            </label>
          )}
          <p>You get a code to enter on the provider’s login page.</p>
          <button type="submit" data-primary>
            Get code
          </button>
        </form>
      )}

      {state.step === 'starting' && <p role="status">Getting a code…</p>}

      {state.step === 'waiting' && (
        <>
          <code className="rc-code">{state.userCode}</code>
          <a href={state.verificationUrl} target="_blank" rel="noreferrer">
            Open the login page
          </a>
          <p role="status">
            Waiting for approval. The code expires {formatDate(state.expiresAt)}
            .
          </p>
        </>
      )}

      {state.step === 'connected' && (
        <p role="status">{state.account.name} is connected.</p>
      )}

      {state.step === 'failed' && (
        <>
          <p role="alert">{FAILURES[state.reason]}</p>
          <button type="button" data-primary onClick={begin}>
            Try again
          </button>
        </>
      )}

      <button type="button" onClick={close}>
        {state.step === 'connected' ? 'Done' : 'Cancel'}
      </button>
    </Modal>
  );
}
