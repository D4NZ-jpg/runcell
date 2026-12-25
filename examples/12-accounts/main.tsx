import { useState } from 'react';
import { createRoot } from 'react-dom/client';
// In your project, import your own copy of the components.
import { AccountsPanel } from '../../packages/accounts/components/AccountsPanel';
import './page.css';

function Page() {
  const [output, setOutput] = useState('');
  const [error, setError] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const call = async (path: string) => {
    setIsBusy(true);
    setError('');
    setOutput('Working…');
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      const result = (await response.json()) as { error?: string };
      setError(result.error ? `The prompt did not run. ${result.error}` : '');
      setOutput(result.error ? '' : JSON.stringify(result, null, 2));
    } catch {
      setError('The request failed. See the terminal.');
      setOutput('');
    }
    setIsBusy(false);
  };

  return (
    <main>
      <h1>Accounts</h1>
      <AccountsPanel endpoint="/api/accounts" />
      <p>
        <button disabled={isBusy} onClick={() => void call('/api/check')}>
          Check accounts
        </button>{' '}
        <button disabled={isBusy} onClick={() => void call('/api/run')}>
          Run a prompt
        </button>
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <pre>{output}</pre>
    </main>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
