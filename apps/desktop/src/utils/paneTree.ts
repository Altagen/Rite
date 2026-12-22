/**
 * Pane Tree Utilities
 *
 * Helper functions for manipulating the pane tree structure
 */

import type {
  AgentConversation,
  AgentPaneNode,
  AnyPaneNode,
  FilesPaneNode,
  FilesSide,
  LeafPaneNode,
  TerminalPaneNode,
  SplitPaneNode,
  SplitDirection,
  LayoutTree,
  TerminalSession,
} from '../types/pane';

/**
 * Generate unique ID using browser crypto API
 */
function generateId(): string {
  return crypto.randomUUID();
}

/**
 * Is this node content, rather than a container of other panes?
 *
 * Deliberately `!== 'split'` rather than `=== 'terminal'`. Almost everything in
 * this file is about the shape of the tree — which node is where, which one has
 * focus, what collapses when one closes — and none of it depends on what a pane
 * displays. The two were the same question only while terminal was the only kind.
 *
 * Asked this way, a kind added to `LeafPaneNode` is handled by every traversal
 * below without a further change.
 *
 * WHAT THIS DOES NOT DO, written down because it claimed otherwise until an agent
 * pane arrived: it does not make the compiler point at the functions that ask about
 * a session. Narrowing a union more tightly than it now is stays valid, so
 * `type === 'terminal'` kept compiling and silently answered "no session" for a pane
 * that holds one — a tab would have reported the wrong terminal count and asked no
 * confirmation before closing work. Those functions go through `paneSession` now, and
 * `pane-tree-check.mjs` holds the behaviour, because a comment cannot.
 */
export function isLeaf(node: AnyPaneNode): node is LeafPaneNode {
  return node.type !== 'split';
}

/**
 * The terminal session this leaf holds, if it holds one.
 *
 * Two kinds do, and for the same reason: a terminal pane is a shell under a PTY and
 * an agent pane is one command under a PTY, both over the same transport. The callers
 * ask "how many live shells does closing this cost" and the answer is yes for both.
 *
 * Structural rather than a list of kinds, so a future pane that holds nothing — an
 * SFTP browser, a manager view — answers correctly by having no session, instead of
 * by being remembered here.
 */
function paneSession(node: LeafPaneNode): TerminalSession | undefined {
  return 'session' in node ? node.session : undefined;
}

/**
 * Create a terminal pane node
 */
export function createTerminalPane(session: TerminalSession, isFocused = false): TerminalPaneNode {
  return {
    id: generateId(),
    type: 'terminal',
    session,
    isFocused,
  };
}

/**
 * Create an agent pane node: a resumed conversation and the session it runs in.
 */
/** A files pane (ADR 0034) on one side, at `startPath` or home. */
export function createFilesPane(
  side: FilesSide,
  isFocused = false,
  startPath?: string,
): FilesPaneNode {
  return {
    id: generateId(),
    type: 'files',
    side,
    isFocused,
    ...(startPath ? { startPath } : {}),
  };
}

/** The tree with leaf `id` replaced by what `fn` makes of it; the same tree when absent. */
export function updateLeaf(
  tree: LayoutTree,
  id: string,
  fn: (leaf: LeafPaneNode) => LeafPaneNode,
): LayoutTree {
  const walk = (node: AnyPaneNode): AnyPaneNode => {
    if (isLeaf(node)) return node.id === id ? fn(node) : node;
    const [a, b] = node.children;
    const first = walk(a);
    const second = walk(b);
    return first === a && second === b ? node : { ...node, children: [first, second] };
  };
  return walk(tree as AnyPaneNode) as LayoutTree;
}

export function createAgentPane(
  session: TerminalSession,
  agent: AgentConversation,
  isFocused = false,
): AgentPaneNode {
  return {
    id: generateId(),
    type: 'agent',
    session,
    agent,
    isFocused,
  };
}

/**
 * Create a split pane node
 */
export function createSplitPane(
  direction: SplitDirection,
  left: AnyPaneNode,
  right: AnyPaneNode,
  ratio = 0.5,
): SplitPaneNode {
  return {
    id: generateId(),
    type: 'split',
    direction,
    ratio,
    children: [left, right],
  };
}

/**
 * Find a pane node by ID in the tree
 */
export function findPaneById(tree: LayoutTree, id: string): AnyPaneNode | null {
  if (!tree) return null;
  if (tree.id === id) return tree;

  if (tree.type === 'split') {
    const leftResult = findPaneById(tree.children[0], id);
    if (leftResult) return leftResult;

    const rightResult = findPaneById(tree.children[1], id);
    if (rightResult) return rightResult;
  }

  return null;
}

/**
 * Find the parent of a pane node
 */
export function findParent(tree: LayoutTree, childId: string): SplitPaneNode | null {
  if (!tree || isLeaf(tree)) return null;

  if (tree.children[0].id === childId || tree.children[1].id === childId) {
    return tree;
  }

  const leftResult = findParent(tree.children[0], childId);
  if (leftResult) return leftResult;

  const rightResult = findParent(tree.children[1], childId);
  return rightResult;
}

/**
 * Which side the new pane takes, and how much of the area it gets.
 *
 * Both default to what a chevron split does — beside or below, half and half — so the
 * menu calls this function with nothing extra. A layout file is the caller that needs
 * them: `split = "left"` and `size = "45%"` have no other way through (ADR 0023).
 */
export interface SplitOptions {
  /** The new pane takes the left or top side instead of the right or bottom one. */
  before?: boolean;
  /** The FIRST child's share of the area, 0.1–0.9. A planner states it from that end
   *  because that is what the tree stores and what `SplitPane` lays out. */
  ratio?: number;
}

/**
 * Split a pane in the specified direction, putting a new terminal beside it
 *
 * The pane being split can be of any kind — splitting an SFTP or agent pane is the
 * same tree operation. What lands next to it is a terminal, which is why this takes
 * a session; opening another kind beside a pane is the registry's job, not this
 * function's.
 */
export function splitPane(
  tree: LayoutTree,
  paneId: string,
  direction: SplitDirection,
  /** A session for a new terminal pane, or a pane already made (a files pane). */
  newSession: TerminalSession | { pane: LeafPaneNode },
  options: SplitOptions = {},
): LayoutTree {
  if (!tree) return null;

  if (tree.id === paneId && isLeaf(tree)) {
    // Found the pane to split - replace it with a split container
    const existingPane: LeafPaneNode = { ...tree, isFocused: false };
    // The new pane gets focus.
    const newPane =
      'pane' in newSession
        ? { ...newSession.pane, isFocused: true }
        : createTerminalPane(newSession, true);

    // Out-of-range ratios are refused at the file's edge with a line number; anything
    // that reaches here is clamped to what the drag handle allows rather than laying
    // out a pane nobody can see.
    const ratio = Math.max(0.1, Math.min(0.9, options.ratio ?? 0.5));
    return options.before
      ? createSplitPane(direction, newPane, existingPane, ratio)
      : createSplitPane(direction, existingPane, newPane, ratio);
  }

  if (tree.type === 'split') {
    // Recursively search in children
    const newLeft = splitPane(tree.children[0], paneId, direction, newSession, options);
    const newRight = splitPane(tree.children[1], paneId, direction, newSession, options);

    return {
      ...tree,
      children: [newLeft || tree.children[0], newRight || tree.children[1]],
    };
  }

  return tree;
}

/**
 * Close a pane and remove it from the tree
 * Returns the updated tree, or null if the tree is now empty
 */
export function closePane(tree: LayoutTree, paneId: string): LayoutTree {
  if (!tree) return null;

  // If this is the only pane, return null (empty tree)
  if (tree.id === paneId && isLeaf(tree)) {
    return null;
  }

  // If this is a split node, check if one of the children is being closed
  if (tree.type === 'split') {
    const [left, right] = tree.children;

    // If left child is being closed, replace split with right child
    if (left.id === paneId) {
      return right;
    }

    // If right child is being closed, replace split with left child
    if (right.id === paneId) {
      return left;
    }

    // Otherwise, recursively close in children
    const newLeft = closePane(left, paneId);
    const newRight = closePane(right, paneId);

    // If one child became null, collapse the split
    if (!newLeft) return newRight;
    if (!newRight) return newLeft;

    return {
      ...tree,
      children: [newLeft, newRight],
    };
  }

  return tree;
}

/**
 * Update focus state in the tree
 */
export function setFocusedPane(tree: LayoutTree, paneId: string): LayoutTree {
  if (!tree) return null;

  if (isLeaf(tree)) {
    return {
      ...tree,
      isFocused: tree.id === paneId,
    };
  }

  return {
    ...tree,
    children: [
      setFocusedPane(tree.children[0], paneId),
      setFocusedPane(tree.children[1], paneId),
    ] as [AnyPaneNode, AnyPaneNode],
  };
}

/**
 * Get the currently focused pane
 */
export function getFocusedPane(tree: LayoutTree): LeafPaneNode | null {
  if (!tree) return null;

  if (isLeaf(tree)) {
    return tree.isFocused ? tree : null;
  }

  const leftResult = getFocusedPane(tree.children[0]);
  if (leftResult) return leftResult;

  const rightResult = getFocusedPane(tree.children[1]);
  return rightResult;
}

/**
 * Get the first leaf pane (for auto-focus when switching tabs)
 */
export function getFirstLeafPane(tree: LayoutTree): LeafPaneNode | null {
  if (!tree) return null;

  if (isLeaf(tree)) {
    return tree;
  }

  // Try left child first
  const leftResult = getFirstLeafPane(tree.children[0]);
  if (leftResult) return leftResult;

  // Then try right child
  const rightResult = getFirstLeafPane(tree.children[1]);
  return rightResult;
}

/**
 * Every live session in the tree, flat.
 *
 * What the callers do with it is count and recognise: how many terminals a tab will
 * close, and whether any of them is a Quick SSH. A leaf that holds no session
 * contributes nothing, which is the right answer and not an error — releasing what a
 * pane holds goes through the kind registry (`disposeAllPanes`) and not through here.
 */
export function getAllSessions(tree: LayoutTree): TerminalSession[] {
  if (!tree) return [];

  if (isLeaf(tree)) {
    const session = paneSession(tree);
    return session ? [session] : [];
  }

  return [...getAllSessions(tree.children[0]), ...getAllSessions(tree.children[1])];
}

/**
 * Get all sessions within a specific pane (including sub-panes if it's a split)
 */
export function getSessionsInPane(tree: LayoutTree, paneId: string): TerminalSession[] {
  if (!tree) return [];

  // If this is the pane we're looking for, return all sessions in it
  if (tree.id === paneId) {
    return getAllSessions(tree);
  }

  // Otherwise, search in children
  if (tree.type === 'split') {
    const leftResult = getSessionsInPane(tree.children[0], paneId);
    if (leftResult.length > 0) return leftResult;

    const rightResult = getSessionsInPane(tree.children[1], paneId);
    return rightResult;
  }

  return [];
}

/**
 * Get all leaf panes from the tree (flat list)
 */
export function getAllPanes(tree: LayoutTree): LeafPaneNode[] {
  if (!tree) return [];

  if (isLeaf(tree)) {
    return [tree];
  }

  return [...getAllPanes(tree.children[0]), ...getAllPanes(tree.children[1])];
}

/** Where keyboard focus can move from a pane. */
export type FocusDirection = 'left' | 'right' | 'up' | 'down';

interface PaneRect {
  leaf: LeafPaneNode;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Every leaf with the rectangle it fills, in a unit square.
 *
 * Computed from the ratios rather than read from the DOM, so the answer is the tree's
 * and the standalone check can hold it. `horizontal` lays its children side by side
 * (`flex-row` in SplitPane), `vertical` stacks them. The divider's few pixels are left
 * out: neighbours share an edge here, which is what "adjacent" needs.
 */
function paneRects(
  node: AnyPaneNode,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  out: PaneRect[],
) {
  if (isLeaf(node)) {
    out.push({ leaf: node, x0, y0, x1, y1 });
    return;
  }
  if (node.direction === 'horizontal') {
    const xm = x0 + (x1 - x0) * node.ratio;
    paneRects(node.children[0], x0, y0, xm, y1, out);
    paneRects(node.children[1], xm, y0, x1, y1, out);
  } else {
    const ym = y0 + (y1 - y0) * node.ratio;
    paneRects(node.children[0], x0, y0, x1, ym, out);
    paneRects(node.children[1], x0, ym, x1, y1, out);
  }
}

/**
 * The pane that keyboard focus moves to from `fromId`, going `direction`, or null.
 *
 * Geometric, not structural: the sibling in the tree is often not the pane on screen
 * next to this one — in a 2×2 grid built as two columns, the pane to the right of the
 * top-left one lives in the other subtree. So: the panes whose near edge lies on this
 * one's far edge. Of those, the one level with this pane's middle wins, then the one
 * sharing the most edge, then the topmost or leftmost. A pane that meets this one only
 * at a corner shares no edge and sorts last; in a tiling it is never alone on that side,
 * so it never wins.
 *
 * No wrap at the edge. Tabs wrap because a strip is a line; panes are a plane, and
 * jumping from the right edge to the left one would land somewhere unrelated.
 */
export function paneInDirection(
  tree: LayoutTree,
  fromId: string,
  direction: FocusDirection,
): LeafPaneNode | null {
  if (!tree) return null;
  const rects: PaneRect[] = [];
  paneRects(tree, 0, 0, 1, 1, rects);
  const from = rects.find((r) => r.leaf.id === fromId);
  if (!from) return null;

  const EPS = 1e-6;
  const horizontal = direction === 'left' || direction === 'right';
  const lo = (r: PaneRect) => (horizontal ? r.y0 : r.x0);
  const hi = (r: PaneRect) => (horizontal ? r.y1 : r.x1);
  const touches = (r: PaneRect) => {
    switch (direction) {
      case 'left':
        return Math.abs(r.x1 - from.x0) < EPS;
      case 'right':
        return Math.abs(r.x0 - from.x1) < EPS;
      case 'up':
        return Math.abs(r.y1 - from.y0) < EPS;
      case 'down':
        return Math.abs(r.y0 - from.y1) < EPS;
    }
  };
  const overlap = (r: PaneRect) => Math.min(hi(r), hi(from)) - Math.max(lo(r), lo(from));
  const middle = (lo(from) + hi(from)) / 2;
  const level = (r: PaneRect) => lo(r) <= middle + EPS && middle - EPS <= hi(r);

  const candidates = rects.filter((r) => r !== from && touches(r));
  candidates.sort(
    (a, b) => Number(level(b)) - Number(level(a)) || overlap(b) - overlap(a) || lo(a) - lo(b),
  );
  return candidates[0]?.leaf ?? null;
}

/**
 * Update split ratio for a split pane
 */
export function updateSplitRatio(tree: LayoutTree, splitId: string, newRatio: number): LayoutTree {
  if (!tree) return null;

  if (tree.id === splitId && tree.type === 'split') {
    return {
      ...tree,
      ratio: Math.max(0.1, Math.min(0.9, newRatio)), // Clamp between 0.1 and 0.9
    };
  }

  if (tree.type === 'split') {
    return {
      ...tree,
      children: [
        updateSplitRatio(tree.children[0], splitId, newRatio),
        updateSplitRatio(tree.children[1], splitId, newRatio),
      ] as [AnyPaneNode, AnyPaneNode],
    };
  }

  return tree;
}

/**
 * Replace a session in the tree (used when updating session data)
 *
 * A leaf that holds no session has nothing to update and is returned untouched. One
 * that does is updated whatever kind it is: a reconnect, a note, an exit status are
 * facts about the session, and an agent pane's session has them too.
 */
export function updateSession(
  tree: LayoutTree,
  sessionId: string,
  updater: (session: TerminalSession) => TerminalSession,
): LayoutTree {
  if (!tree) return null;

  if (isLeaf(tree)) {
    // Only a leaf that holds a session has one to update; a files pane holds none.
    if ('session' in tree && tree.session.id === sessionId) {
      return { ...tree, session: updater(tree.session) };
    }
    return tree;
  }

  return {
    ...tree,
    children: [
      updateSession(tree.children[0], sessionId, updater),
      updateSession(tree.children[1], sessionId, updater),
    ] as [AnyPaneNode, AnyPaneNode],
  };
}

/**
 * Extract a pane from the tree and return both the extracted pane and the updated tree
 * This is used for detaching a pane to create a new tab group
 */
export function extractPane(
  tree: LayoutTree,
  paneId: string,
): { extractedPane: LeafPaneNode | null; remainingTree: LayoutTree } {
  if (!tree) {
    return { extractedPane: null, remainingTree: null };
  }

  // If this is the pane we want to extract
  if (tree.id === paneId && isLeaf(tree)) {
    return { extractedPane: tree, remainingTree: null };
  }

  // If this is a split node, check children
  if (tree.type === 'split') {
    const [left, right] = tree.children;

    // Check if left child is the target pane
    if (left.id === paneId && isLeaf(left)) {
      return { extractedPane: left, remainingTree: right };
    }

    // Check if right child is the target pane
    if (right.id === paneId && isLeaf(right)) {
      return { extractedPane: right, remainingTree: left };
    }

    // Recursively search in left subtree
    const leftResult = extractPane(left, paneId);
    if (leftResult.extractedPane) {
      // If we found it in left, keep right and update left
      if (!leftResult.remainingTree) {
        // Left became empty, just return right
        return { extractedPane: leftResult.extractedPane, remainingTree: right };
      }
      // Reconstruct the split with updated left
      return {
        extractedPane: leftResult.extractedPane,
        remainingTree: {
          ...tree,
          children: [leftResult.remainingTree, right],
        },
      };
    }

    // Recursively search in right subtree
    const rightResult = extractPane(right, paneId);
    if (rightResult.extractedPane) {
      // If we found it in right, keep left and update right
      if (!rightResult.remainingTree) {
        // Right became empty, just return left
        return { extractedPane: rightResult.extractedPane, remainingTree: left };
      }
      // Reconstruct the split with updated right
      return {
        extractedPane: rightResult.extractedPane,
        remainingTree: {
          ...tree,
          children: [left, rightResult.remainingTree],
        },
      };
    }
  }

  return { extractedPane: null, remainingTree: tree };
}

/**
 * Reorganize panes by moving a source pane to a specific edge of a target pane
 *
 * @param tree - The current pane tree
 * @param sourcePaneId - The pane being moved
 * @param targetPaneId - The pane we're dropping onto
 * @param position - Which edge to drop on ('top', 'bottom', 'left', 'right')
 * @returns The reorganized tree
 */
export function reorganizePane(
  tree: LayoutTree,
  sourcePaneId: string,
  targetPaneId: string,
  position: 'top' | 'bottom' | 'left' | 'right',
): LayoutTree {
  if (!tree || sourcePaneId === targetPaneId) return tree;

  // First, extract the source pane from the tree
  const { extractedPane, remainingTree } = extractPane(tree, sourcePaneId);
  if (!extractedPane) return tree;

  // Helper to find and replace the target pane with a new split
  function replaceTargetPane(node: LayoutTree): LayoutTree {
    if (!node) return null;

    if (node.id === targetPaneId && isLeaf(node)) {
      // Found the target pane - create a split with source and target
      const direction = position === 'left' || position === 'right' ? 'horizontal' : 'vertical';
      const ratio = 0.5;

      // Determine order based on position (extractedPane is guaranteed non-null by the guard above)
      const children: [AnyPaneNode, AnyPaneNode] =
        position === 'left' || position === 'top'
          ? [extractedPane!, node] // Source on left/top
          : [node, extractedPane!]; // Source on right/bottom

      return createSplitPane(direction, children[0], children[1], ratio);
    }

    if (node.type === 'split') {
      return {
        ...node,
        children: [replaceTargetPane(node.children[0]), replaceTargetPane(node.children[1])] as [
          AnyPaneNode,
          AnyPaneNode,
        ],
      };
    }

    return node;
  }

  // Apply the reorganization to the remaining tree
  return replaceTargetPane(remainingTree);
}

/**
 * The leaf a zoomed tab shows alone, or null when it shows its whole layout.
 *
 * Derived rather than stored as a fact: a zoom names a pane, and the tree is the only
 * judge of whether that pane is still there and still has company. Closing it, detaching
 * it, or closing everything else around it ends the zoom without anyone clearing it.
 */
export function zoomedLeaf(tree: LayoutTree, zoomedPaneId?: string | null): LeafPaneNode | null {
  if (!tree || isLeaf(tree) || !zoomedPaneId) return null;
  const node = findPaneById(tree, zoomedPaneId);
  return node && isLeaf(node) ? node : null;
}

/**
 * Exchange the places of two leaves, each keeping its own node.
 *
 * Nothing is recreated: the nodes move, sessions and all, and every split keeps its id,
 * direction and ratio. Focus travels with the node that had it. The same tree when either
 * id is not a leaf of it, or when they are the same pane.
 */
export function swapPanes(tree: LayoutTree, aId: string, bId: string): LayoutTree {
  if (!tree || aId === bId) return tree;
  const a = findPaneById(tree, aId);
  const b = findPaneById(tree, bId);
  if (!a || !b || !isLeaf(a) || !isLeaf(b)) return tree;
  const walk = (node: AnyPaneNode): AnyPaneNode => {
    if (node.id === aId) return b;
    if (node.id === bId) return a;
    if (isLeaf(node)) return node;
    return { ...node, children: [walk(node.children[0]), walk(node.children[1])] };
  };
  return walk(tree);
}

/**
 * Where a leaf sits, told by what will still be there once it is gone.
 *
 * Closing a leaf collapses its parent split: the sibling takes the parent's place, under
 * the sibling's own id. So the sibling, the parent's direction and ratio, and which side
 * the leaf was on are enough to put it back exactly. Null for a tab's only pane, which has
 * no neighbour to come back beside.
 */
export interface PaneSlot {
  /** The node the leaf's sibling was — a leaf or a whole split. */
  anchorId: string;
  /**
   * The split that held the two, which closing removes. Putting the leaf back rebuilds it
   * under this same id, so a pane closed before this one, whose anchor was that split,
   * still finds it: closes undone newest first rebuild the layout they came from.
   */
  parentId: string;
  direction: SplitDirection;
  /** The leaf was the first child: left of, or above, its anchor. */
  before: boolean;
  /** The parent's ratio: the first child's share, as the tree stores it. */
  ratio: number;
}

export function paneSlot(tree: LayoutTree, paneId: string): PaneSlot | null {
  const parent = findParent(tree, paneId);
  if (!parent) return null;
  const before = parent.children[0].id === paneId;
  return {
    anchorId: parent.children[before ? 1 : 0].id,
    parentId: parent.id,
    direction: parent.direction,
    before,
    ratio: parent.ratio,
  };
}

/**
 * Put `leaf` back into the slot `paneSlot` read, or the same tree when the anchor is gone.
 *
 * Unlike `splitPane`, the anchor can be a split: a closed pane comes back beside whatever
 * took its place, which is often a whole group.
 */
export function insertAtSlot(tree: LayoutTree, slot: PaneSlot, leaf: LeafPaneNode): LayoutTree {
  if (!tree || !findPaneById(tree, slot.anchorId)) return tree;
  // Its old id, unless something holds it already: two nodes sharing an id would make
  // every lookup in this file answer for the wrong one.
  const id = findPaneById(tree, slot.parentId) ? undefined : slot.parentId;
  const walk = (node: AnyPaneNode): AnyPaneNode => {
    if (node.id === slot.anchorId) {
      const split = slot.before
        ? createSplitPane(slot.direction, leaf, node, slot.ratio)
        : createSplitPane(slot.direction, node, leaf, slot.ratio);
      return id ? { ...split, id } : split;
    }
    if (isLeaf(node)) return node;
    return { ...node, children: [walk(node.children[0]), walk(node.children[1])] };
  };
  return walk(tree);
}

/** The tree with every leaf replaced by what `fn` makes of it. */
export function mapLeaves(tree: LayoutTree, fn: (leaf: LeafPaneNode) => LeafPaneNode): LayoutTree {
  const walk = (node: AnyPaneNode): AnyPaneNode =>
    isLeaf(node)
      ? fn(node)
      : { ...node, children: [walk(node.children[0]), walk(node.children[1])] };
  return tree ? walk(tree) : null;
}
