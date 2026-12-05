import type { ReactNode } from 'react';

interface CallNoteProps {
  icon: ReactNode;
  tone?: 'warning' | 'info';
  children: ReactNode;
}

export function CallNote({ icon, tone = 'warning', children }: CallNoteProps) {
  return (
    <div role="status" className="sc-call-warning" data-tone={tone}>
      <span className="sc-call-warning__icon" aria-hidden="true">
        {icon}
      </span>
      <span className="sc-call-warning__text">{children}</span>
    </div>
  );
}
