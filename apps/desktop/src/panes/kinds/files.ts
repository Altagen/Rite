/**
 * The files pane kind (ADR 0034): a browser on this computer or on one machine.
 *
 * `canSplit` is true for the reason it is for an agent: a browser is most useful beside
 * something else — a terminal on the same machine, or another browser to copy to.
 */
import type { PaneKind } from '../registry';
import type { FilesPaneNode } from '../../types/pane';
import { FilesSessions } from '../../utils/filesSessions';
import { translate } from '../../i18n/translate';
import { FilesPaneContent } from './FilesPaneContent';

export const filesKind: PaneKind<FilesPaneNode> = {
  canSplit: true,
  Content: FilesPaneContent,
  title: (node) =>
    node.side.kind === 'local'
      ? translate('files.thisComputer')
      : node.side.kind === 'remote'
        ? node.side.connectionName
        : translate('files.pickSource'),
  // Closing the pane ends its SFTP session; a local pane holds nothing.
  dispose: async (node) => {
    await FilesSessions.close(node.id);
  },
};
