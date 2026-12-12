// A job's id, small, as ctl and the handover name it, with a button that copies it.

import { useRef, useState } from 'react';

export function JobId({ id }: { id: string }) {
  const text = useRef<HTMLElement>(null);
  const [said, setSaid] = useState<string | null>(null);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(id);
      setSaid('Copied');
    } catch {
      // No clipboard: select the id so Ctrl+C copies it.
      const range = document.createRange();
      if (text.current) range.selectNodeContents(text.current);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      setSaid('Press Ctrl+C');
    }
    setTimeout(() => setSaid(null), 1500);
  };

  return (
    <span className="job-id">
      <code ref={text}>{id}</code>
      <button type="button" className="copy" title={`Copy ${id}`} onClick={() => void copy()}>
        {said ?? 'Copy'}
      </button>
    </span>
  );
}
