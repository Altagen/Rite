/**
 * Reading a live pane tree back into the plan that would rebuild it.
 *
 * WHY THIS EXISTS. Duplicating a tab cannot copy its panes: each one holds a live
 * session, and an SSH connection is not a value you can clone. What a duplicate means is
 * "the same arrangement, against the same targets, with fresh sessions" — which is exactly
 * what `handleApplyLayout` already does from a `TabPlan`. So the only missing piece is the
 * direction nobody had needed yet: tree → plan. Going that way means duplicate reuses the
 * opener that layouts have been exercising all along, instead of a second tree-walker that
 * would drift from it.
 *
 * Saving the current arrangement as a layout goes through here too: tree → plan here, then
 * plan → file in `layoutFromPlans` (layoutsFormat.ts). For that one the caller passes
 * `PlanOptions`, because a file outlives the sessions: a machine is named as the library
 * names it, and a pane's header travels with it.
 *
 * ORDER IS THE WHOLE PROBLEM. `splitPane` cuts an EXISTING pane, so a step can only run
 * once its anchor is on screen. A depth-first walk that emitted each subtree completely
 * would try to split panes that do not exist yet. So each node emits its own cut first and
 * recurses after: the top-level cut, then what happens inside each side.
 *
 * WHAT IS DELIBERATELY NOT PRESERVED. Focus, pane ids, and anything a session accumulated
 * — scrollback, a running job, a shell's history. A duplicate is a fresh pair of terminals
 * arranged alike, and pretending otherwise by carrying an id would make two panes claim
 * one session.
 *
 * Imports nothing at runtime, so `e2e/tab-plan-check.mjs` can load it with Node's type
 * stripping — the same reason `commands.ts` and `palette.ts` import nothing.
 */
import type { AnyPaneNode, LeafPaneNode } from '../types/pane';
// With the extension, because this module is also loaded raw: `tab-plan-check.mjs`
// hands it to Node, whose ESM loader resolves no extensions. Vite and tsc both accept
// it (`allowImportingTsExtensions`), so one spelling serves both — which is what lets
// `isLeaf` have exactly one definition instead of a copy per reader.
import { isLeaf } from '../utils/paneTree.ts';
import type { LayoutPane, SplitStep, TabPlan } from './layoutsFormat';

/** The connection id a local shell carries, as `Workspace.localSession` mints it. */
const LOCAL = 'local';

/** A Quick SSH session's connection id, as `Workspace` mints it: `quick-<session>`. */
const QUICK = 'quick-';

/**
 * How a plan that will be WRITTEN differs from one that is opened straight away.
 *
 * A duplicate opens at once and passes none of this. A saved layout is read later, maybe on
 * another computer, so two things it says have to hold up on their own.
 */
export interface PlanOptions {
  /**
   * The machine a pane names, from its connection: the library's name for it, or
   * `undefined` for a pane no layout can name. A session's `connectionName` is its pane
   * header, which a layout may have set to something else ("api" on `web-01`), and a Quick
   * SSH session is not in the library at all.
   */
  machineOf?: (connectionId: string, connectionName: string) => string | undefined;
  /**
   * Carry a terminal's header as the pane's `name`, when it is not the one the pane would
   * get anyway: the machine's own name, or the shell's `Local Terminal (…)`.
   */
  headers?: boolean;
}

/** The header a local shell gets when nothing names it (`Workspace.localSession`). */
const DEFAULT_LOCAL_HEADER = /^Local Terminal \(.*\)$/;

/**
 * What one live pane asks for, as a plan pane.
 *
 * `machine` is a NAME, because that is what a plan names and what the opener resolves
 * against this computer's library — so a duplicate inherits the same "machine not found"
 * fallback a layout gets, rather than a second answer to the same question. A local shell
 * names no machine.
 *
 * `command` is empty on purpose. A session's `initialCommand` already ran, in the pane
 * being duplicated; replaying it would re-run a deploy, a `rm`, or whatever the preset
 * was, which is not what copying an arrangement means.
 */
function paneFor(leaf: LeafPaneNode, options: PlanOptions = {}): LayoutPane {
  const machineOf = (id: string, name: string): string | undefined =>
    (options.machineOf ? options.machineOf(id, name) : name)?.trim() || undefined;
  // A files pane is planned as one: the same side, where it was asked to open.
  if (leaf.type === 'files') {
    const side = leaf.side;
    const machine =
      side.kind === 'remote' ? machineOf(side.connectionId, side.connectionName) : undefined;
    return {
      kind: 'files',
      command: '',
      ...(machine ? { machine } : {}),
      ...(side.kind === 'pick' ? { pick: true } : {}),
      ...(leaf.startPath ? { path: leaf.startPath } : {}),
    };
  }
  const connection =
    'session' in leaf
      ? { id: leaf.session.connectionId, name: leaf.session.connectionName }
      : { id: LOCAL, name: '' };
  const machine = connection.id === LOCAL ? undefined : machineOf(connection.id, connection.name);
  const header = connection.name.trim();
  const named =
    options.headers &&
    header &&
    !connection.id.startsWith(QUICK) &&
    header !== machine &&
    !(connection.id === LOCAL && DEFAULT_LOCAL_HEADER.test(header));
  return {
    ...(machine ? { machine } : {}),
    command: '',
    ...(named ? { name: header } : {}),
  };
}

/**
 * Is this a Quick SSH session? Its host is not in the library, so a written layout cannot
 * name it: a caller's `machineOf` answers `undefined`, and the pane is a plain shell.
 */
export function isQuickConnection(connectionId: string): boolean {
  return connectionId.startsWith(QUICK);
}

/**
 * The first leaf a walk of this subtree reaches: the pane that holds its area.
 *
 * `isLeaf` comes from `paneTree` rather than being written again here. It WAS written
 * again here, narrowed to `type === 'terminal'`, and the day a second kind arrived the
 * compiler failed this file — which is the only reason the copy was found. Both kinds
 * that exist hold a session, and a kind that holds none will fail here loudly for the
 * same reason, which is better than a plan quietly naming the wrong machine.
 */
function firstLeaf(node: AnyPaneNode): LeafPaneNode {
  let at = node;
  while (!isLeaf(at)) at = at.children[0];
  return at;
}

/**
 * The plan that would rebuild `tree`, with `tabName` as the tab it opens.
 *
 * Pure: no DOM, no sessions opened, no ids minted. Hand the result to the same opener a
 * layout uses.
 */
export function planFromTree(
  tree: AnyPaneNode,
  tabName: string | null,
  options?: PlanOptions,
): TabPlan {
  const panes: LayoutPane[] = [paneFor(firstLeaf(tree), options)];
  const steps: SplitStep[] = [];

  /** `node`'s area is currently held by `panes[anchor]`. */
  const walk = (node: AnyPaneNode, anchor: number): void => {
    if (isLeaf(node)) return;
    // The second child is the pane being added; the first keeps the anchor's place, which
    // is what `before: false` says. A finished tree cannot tell which side was cut out of
    // which — the two are symmetric — so this picks one consistently and the geometry
    // comes out the same either way.
    const added = panes.length;
    panes.push(paneFor(firstLeaf(node.children[1]), options));
    steps.push({
      pane: added,
      anchor,
      direction: node.direction,
      before: false,
      ratio: node.ratio,
    });
    // This cut first, then what happens inside each side: a step cannot anchor to a pane
    // that is not on screen yet.
    walk(node.children[0], anchor);
    walk(node.children[1], added);
  };

  walk(tree, 0);
  return { tab: tabName, panes, steps };
}
