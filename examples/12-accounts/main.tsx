import { useState } from 'react';
import { createRoot } from 'react-dom/client';
// In your project, import your own copy of the components.
import { AccountsPanel } from '../../packages/accounts/components/AccountsPanel';
import './page.css';

function Page() {
  const [output, setOutput] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const call = async (path: string) => {
    setIsBusy(true);
    setOutput('Working…');
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      setOutput(JSON.stringify(await response.json(), null, 2));
    } catch {
      setOutput('The request failed. See the terminal.');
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
      <pre>{output}</pre>
    </main>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
