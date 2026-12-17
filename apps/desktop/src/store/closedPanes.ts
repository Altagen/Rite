/**
 * What the reopen stack keeps of a closed pane or tab.
 *
 * The stack is a reflex, not a history: it keeps where a pane pointed, so a new session can
 * open there again. Two things it must not keep:
 *
 * - `initialCommand`. It already ran in the pane that closed; held in memory it is a
 *   command line, sometimes with a token in it, kept for the life of the window for no use.
 *   A reopened pane never replays it.
 * - A Quick SSH pane. It is a connection typed once and saved nowhere, so there is nothing
 *   to reconnect to without asking for it all again. A pane alone was left out; one inside a
 *   tab was not, and the tab reopened it by its label, `user@host`, against the library.
 */

// With the extension: `e2e/closed-panes-check.mjs` loads this module raw in Node.
import { closePane, isLeaf, mapLeaves } from '../utils/paneTree.ts';
import type { AnyPaneNode, LayoutTree, LeafPaneNode } from '../types/pane';

/** A Quick SSH pane: its session's connection id is minted `quick-…`. */
export const isQuickSsh = (leaf: LeafPaneNode): boolean =>
  'session' in leaf && leaf.session.connectionId.startsWith('quick-');

/** The leaf as the stack keeps it: no command to run. */
export function keptLeaf(leaf: LeafPaneNode): LeafPaneNode {
  if (!('session' in leaf) || leaf.session.initialCommand === undefined) return leaf;
  const session = { ...leaf.session };
  delete session.initialCommand;
  return { ...leaf, session } as LeafPaneNode;
}

/**
 * A tab's tree as the stack keeps it: its Quick SSH panes closed out of it, the rest without
 * their commands. `null` when nothing is left to reopen.
 */
export function keptTree(tree: AnyPaneNode): LayoutTree {
  const quick: string[] = [];
  const walk = (node: AnyPaneNode) => {
    if (isLeaf(node)) {
      if (isQuickSsh(node)) quick.push(node.id);
    } else {
      walk(node.children[0]);
      walk(node.children[1]);
    }
  };
  walk(tree);
  let kept: LayoutTree = tree;
  for (const id of quick) kept = closePane(kept, id);
  return mapLeaves(kept, keptLeaf);
}
