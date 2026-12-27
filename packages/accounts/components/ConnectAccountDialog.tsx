'use client';

import {
  useConnectAccount,
  type Account,
  type LoginFailure,
} from '@runcell/accounts/react';
import { useState } from 'react';
import { CopyableCode } from './CopyableCode';
import { formatTime } from './format';
import { Icon } from './icons';
import { Modal } from './Modal';

const FAILURES: Record<LoginFailure, { title: string; text: string }> = {
  expired: {
    title: 'The code expired',
    text: 'Nobody approved it in time. Get a new code and try again.',
  },
  different_account: {
    title: 'That is a different account',
    text: 'Nothing was changed. Sign in with the original account, or add this one as a new account.',
  },
  already_added: {
    title: 'Already in the list',
    text: 'This provider account was added before. Nothing was changed.',
  },
  unknown: {
    title: 'The login did not finish',
    text: 'Nothing was changed. Try again in a moment.',
  },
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
    start(
      account ? { accountId: account.id } : newName ? { name: newName } : {},
    ).catch((error: unknown) => {
      // Only onConnected can fail here: the login is done, the page is not.
      reportError(error);
    });
  };
  const cancelButton = (
    <button type="button" className="rc-button" onClick={close}>
      Cancel
    </button>
  );

  return (
    <Modal
      title={account ? 'Reconnect account' : 'Add account'}
      subtitle={account?.name}
      onClose={close}
    >
      {(state.step === 'idle' || state.step === 'starting') && (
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
                placeholder="For example, prod-1"
                onChange={event => {
                  setName(event.target.value);
                }}
              />
            </label>
          )}
          <p>
            You get a code to enter on the provider’s login page.
            {account && ' Sign in with the same provider account as before.'}
          </p>
          <footer>
            {cancelButton}
            <button
              type="submit"
              className="rc-button"
              data-primary
              disabled={state.step === 'starting'}
            >
              {state.step === 'starting' ? 'Getting a code…' : 'Get code'}
            </button>
          </footer>
        </form>
      )}

      {state.step === 'waiting' && (
        <>
          <p>
            Enter this code on the login page.
            {account && ' Sign in with the same provider account as before.'}
          </p>
          <CopyableCode code={state.userCode} />
          <p className="rc-waiting" role="status">
            Waiting for approval. The code expires at{' '}
            {formatTime(state.expiresAt)}.
          </p>
          <footer>
            {cancelButton}
            <a
              className="rc-button"
              data-primary
              href={state.verificationUrl}
              target="_blank"
              rel="noreferrer"
            >
              Open login page <Icon name="external" />
            </a>
          </footer>
        </>
      )}

      {state.step === 'connected' && (
        <>
          <div className="rc-result" data-status="ready" role="status">
            <strong>
              {account ? 'Connected' : `${state.account.name} is connected`}
            </strong>
            <p>New runs can use this account now.</p>
          </div>
          <footer>
            <button
              type="button"
              className="rc-button"
              data-primary
              onClick={close}
            >
              Done
            </button>
          </footer>
        </>
      )}

      {state.step === 'failed' && (
        <>
          <div className="rc-result" data-status="login_lost" role="alert">
            <strong>{FAILURES[state.reason].title}</strong>
            <p>{FAILURES[state.reason].text}</p>
          </div>
          <footer>
            {cancelButton}
            <button
              type="button"
              className="rc-button"
              data-primary
              onClick={begin}
            >
              Try again
            </button>
          </footer>
        </>
      )}
    </Modal>
  );
}
