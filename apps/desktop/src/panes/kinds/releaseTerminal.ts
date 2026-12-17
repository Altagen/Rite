/**
 * Release a terminal pane: end its server session and drop its screen from the pool.
 *
 * Shared by the terminal and agent kinds, which are one SSH channel underneath. The pool
 * entry goes even when the server refuses: the pane is gone either way, and a screen nobody
 * can reach again is only memory.
 */
import { Backend } from '../../utils/backend';
import { terminalPool } from '../../utils/terminalPool';

export async function releaseTerminal(sessionId: string): Promise<void> {
  try {
    await Backend.Terminal.disconnectTerminal(terminalPool.liveSession(sessionId));
  } finally {
    terminalPool.remove(sessionId);
  }
}
