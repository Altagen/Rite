/**
 * The terminal pane kind: what it can do, what it shows, and what it holds open.
 */

import type { PaneKind } from '../registry';
import type { TerminalPaneNode } from '../../types/pane';
import { releaseTerminal } from './releaseTerminal';
import { TerminalPaneContent } from './TerminalPaneContent';

export const terminalKind: PaneKind<TerminalPaneNode> = {
  canSplit: true,
  Content: TerminalPaneContent,
  title: (node) => node.session.connectionName,
  dispose: (node) => releaseTerminal(node.session.id),
};
