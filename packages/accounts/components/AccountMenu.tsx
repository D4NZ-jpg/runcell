'use client';

import { useRef } from 'react';
import { Icon } from './icons';

export interface AccountMenuItem {
  label: string;
  onSelect: () => void;
  isDanger?: boolean;
}

export interface AccountMenuProps {
  /** Of the account, for assistive technology. */
  name: string;
  items: AccountMenuItem[];
  isBusy: boolean;
}

/** More actions for one account. Closes when one is chosen or focus leaves. */
export function AccountMenu({ name, items, isBusy }: AccountMenuProps) {
  const details = useRef<HTMLDetailsElement>(null);
  const close = () => details.current?.removeAttribute('open');
  return (
    <details
      ref={details}
      className="rc-menu"
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) close();
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') close();
      }}
    >
      <summary
        className="rc-button"
        aria-label={`More actions for ${name}`}
        aria-disabled={isBusy}
        onClick={event => {
          if (isBusy) event.preventDefault();
        }}
      >
        More <Icon name="chevron" />
      </summary>
      {/* Keeps the focus, so Safari does not close the menu before the click. */}
      <div
        onMouseDown={event => {
          event.preventDefault();
        }}
      >
        {items.map(({ label, onSelect, isDanger }) => (
          <button
            key={label}
            type="button"
            data-danger={isDanger ? '' : undefined}
            onClick={() => {
              close();
              onSelect();
            }}
          >
            {label}
          </button>
        ))}
      </div>
    </details>
  );
}
