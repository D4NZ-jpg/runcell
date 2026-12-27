'use client';

import { useState } from 'react';
import { Icon } from './icons';

export function CopyableCode({ code }: { code: string }) {
  const [isCopied, setIsCopied] = useState(false);
  const copy = async () => {
    // Without clipboard access, the code can still be selected.
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      return;
    }
    setIsCopied(true);
  };
  return (
    <div className="rc-code">
      <code>{code}</code>
      <button type="button" onClick={() => void copy()}>
        <Icon name={isCopied ? 'check' : 'copy'} />
        {isCopied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
