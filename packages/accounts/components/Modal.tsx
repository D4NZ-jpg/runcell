'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import './accounts.css';

export interface ModalProps {
  title: string;
  subtitle?: string | undefined;
  onClose: () => void;
  children: ReactNode;
}

/** The native dialog traps focus and closes on Escape. */
export function Modal({ title, subtitle, onClose, children }: ModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="rc-dialog"
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2 id={titleId}>{title}</h2>
        {subtitle && <p>{subtitle}</p>}
      </header>
      {children}
    </dialog>
  );
}
