// A failure that says git has no saved login for a repo's remote (core/gitlogin.ts) gets one button: a terminal tab in the
// repo's folder, where git can ask for the login the steps say to save. Shown on a stopped job's panel and under the box
// when Start job is refused; nothing for any other reason, and nothing in a host that can't open a terminal.

import { useState } from 'react';
import { isLoginMessage } from '../../core/gitlogin.js';
import { useHostWindow } from './apiContext.js';

export function GitLoginTerminal({ reason, path }: { reason: string; path: string }) {
  const window = useHostWindow();
  const [said, setSaid] = useState<string | null>(null);
  if (!isLoginMessage(reason) || path === '' || !window.workLoop.openRepoTerminal) return null;
  return (
    <>
      <button type="button" onClick={() => void window.workLoop.openRepoTerminal?.(path).then(setSaid)}>
        Open a terminal in the repo
      </button>
      {said && <span className="error small">{said}</span>}
    </>
  );
}
