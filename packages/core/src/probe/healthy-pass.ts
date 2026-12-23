import { basename, join } from 'node:path';
import type { ProbeEndSweep, ProbeSweepFailure } from './controls';
import {
  applyLeftovers,
  captureLeftovers,
  composeLeftovers,
  readTreeState,
  treeId,
  type CapturedTree,
  type Leftovers,
  type LeftoverStore,
  type TreeState,
} from './leftovers';
import { featureLabel, probeKey, type PlannedProbe } from './matrix';
import { runPool } from './pool';
import type { ProbeProcessResult } from './probe-process';
import { ProbeSetupError, type ProbeSandbox, type ProbeSandboxSource } from './sandbox';
import { writeSharedStart, type SharedCommandAccess } from './shared-command';
import { listing } from './tree-integrity';

/**
 * The healthy probes of a `hash-sweep`/`sweep-only` matrix, run feature by feature in
 * parallel instead of all in one shared sandbox.
 *
 * One shared, sequential sandbox proved three things, and each keeps its own proof here:
 *
 * 1. Every gate is green on the untouched repo — the START pass: each feature's probes
 *    in order, in a fresh sandbox of their own. (Stricter than before: a gate that was
 *    green only because of what an earlier feature left behind is now caught.)
 * 2. The machine is still healthy after the last mutation — the END sweep: every
 *    healthy probe really runs again, and only once every mutation has finished.
 * 3. No gate breaks in a tree the gates before it already ran in — the same end sweep:
 *    each feature starts from the snapshot PLUS everything the features before it left
 *    behind, which is the very tree the sequential pass would have shown it.
 *
 * (3) is not assumed. After its probes, each sweep sandbox must hold exactly the tree
 * the next feature was given; by induction the parallel sweep then IS the sequential
 * one. Where it does not — or where leftovers cannot be reproduced — the features after
 * that point run one after another in that same sandbox, as they always did.
 */
type LeftTree = CapturedTree | { unknown: string };

export type HealthyGroup = {
  feature: string;
  probes: PlannedProbe[];
  /** Start-pass outcome per probe, keyed by `probeKey`. */
  results: Map<string, ProbeProcessResult>;
  /** What the start pass left behind, or why that cannot be reproduced. */
  left?: LeftTree;
  /** How long the start pass took: the estimate for this feature's mutations and its sweep. */
  durationMs?: number;
  /** `setup.post` failed while preparing this group's sandbox: none of its probes ran. */
  setupError?: ProbeSetupError;
};

type HealthyRole = 'baseline' | 'sweep';

export type HealthyPassContext = {
  source: ProbeSandboxSource;
  /** Let identical first commands on identical trees run once per pass (see `shared-command.ts`). */
  shareCommands: boolean;
  runProbe(
    planned: PlannedProbe,
    role: HealthyRole,
    sandbox: string,
    share?: SharedCommandAccess,
  ): Promise<ProbeProcessResult>;
  /** Called once per sandbox: disposes of it, or keeps and records it (`--keep-sandbox`). */
  finish(sandbox: ProbeSandbox, kind: HealthyRole, feature: string, startedAt: number): Promise<void>;
};

export type HealthySweep = Pick<ProbeEndSweep, 'ran' | 'skipped' | 'failures' | 'sequentialFrom'> & {
  /**
   * Start-pass results the sweep overturned: green alone, but not in a tree other
   * features had already run in. The shared sandbox reported those on the baseline.
   */
  overturned: Map<string, ProbeProcessResult>;
};

/** One group per feature, in matrix order. */
export function groupByFeature(baselines: PlannedProbe[]): HealthyGroup[] {
  const groups = new Map<string, HealthyGroup>();
  for (const planned of baselines) {
    const feature = featureLabel(planned.feature);
    const group: HealthyGroup = groups.get(feature) ?? { feature, probes: [], results: new Map() };
    group.probes.push(planned);
    groups.set(feature, group);
  }
  return [...groups.values()];
}

/** The start pass of one feature: a fresh sandbox, its probes in order, a record of what they left. */
export async function runHealthyStart(group: HealthyGroup, ctx: HealthyPassContext): Promise<void> {
  const startedAt = Date.now();
  let sandbox;
  try {
    sandbox = await ctx.source.createRun();
  } catch (error) {
    if (!(error instanceof ProbeSetupError)) {
      throw error;
    }
    group.setupError = error;
    return;
  }
  try {
    group.left = await runGroup(group, 'baseline', { sandbox, tree: [] }, ctx, (planned, result) => {
      group.results.set(keyOf(planned), result);
    });
  } finally {
    group.durationMs = Date.now() - startedAt;
    await ctx.finish(sandbox, 'baseline', group.feature, startedAt);
  }
}

/** One feature's probes, in order, in a sandbox that was given `tree`. Returns the tree they leave. */
async function runGroup(
  group: HealthyGroup,
  role: HealthyRole,
  { sandbox, tree }: { sandbox: ProbeSandbox; tree: Leftovers },
  ctx: HealthyPassContext,
  onResult: (planned: PlannedProbe, result: ProbeProcessResult) => Promise<void> | void,
): Promise<LeftTree> {
  const store = leftoverStore(ctx.source);
  let start: TreeState | undefined;
  let unknown: string | undefined;
  if (ctx.source.hasPostSetup) {
    unknown = '`setup.post` runs separately in every sandbox, so no two of them are provably the same';
  } else {
    try {
      start = await readTreeState(sandbox.path);
    } catch (error) {
      unknown = messageOf(error);
    }
  }
  let share: Omit<SharedCommandAccess, 'probe'> | undefined;
  if (ctx.shareCommands && start) {
    const shared = join(ctx.source.root, 'shared');
    const startPath = join(shared, 'start', `${basename(sandbox.path)}.json`);
    if (await writeSharedStart(startPath, { state: start, applied: tree, store })) {
      // Per pass: the end sweep must run everything again.
      share = { dir: join(shared, role), startPath };
    }
  }
  for (const planned of group.probes) {
    const probe = `${group.feature}/${planned.probe.name}`;
    await onResult(planned, await ctx.runProbe(planned, role, sandbox.path, share && { ...share, probe }));
  }
  if (!start) {
    return { unknown: unknown ?? 'its sandbox could not be read' };
  }
  try {
    return await captureLeftovers({ root: sandbox.path, start, applied: tree, store });
  } catch (error) {
    // Whatever cannot be described exactly is never guessed at: the sweep keeps the real sandbox instead.
    return { unknown: messageOf(error) };
  }
}

export async function runHealthySweep(
  groups: HealthyGroup[],
  parallelism: number,
  ctx: HealthyPassContext,
): Promise<HealthySweep> {
  const { trees, firstUnknown } = predictTrees(groups);
  /** Per group, so that results from a tree that turns out wrong can be dropped. */
  const verdicts = groups.map(() => ({
    failures: new Map<string, ProbeSweepFailure>(),
    overturned: new Map<string, ProbeProcessResult>(),
  }));
  /** The first group whose final tree is not the one the next group was given, with its real sandbox. */
  let stray: { index: number; sandbox: ProbeSandbox; startedAt: number; reason: string } | undefined;
  let unreproducible: string | undefined;
  let skipped: string | undefined;

  const judge = async (index: number, planned: PlannedProbe, result: ProbeProcessResult, untouched: boolean) => {
    const group = groups[index] as HealthyGroup;
    const { failures, overturned } = verdicts[index] as (typeof verdicts)[number];
    const key = keyOf(planned);
    if (result.outcome === 'passed') {
      return;
    }
    if (result.outcome !== 'inapplicable') {
      failures.set(key, {
        feature: group.feature,
        probe: planned.probe.name,
        reason: result.reason ?? result.outcome,
      });
    }
    // Red in a used tree: the leftovers' doing, or the machine's? A pristine tree tells them apart.
    // A start pass that was already red stays red: only a green can be overturned.
    if (untouched || group.results.get(key)?.outcome !== 'passed') {
      return;
    }
    if (result.outcome === 'inapplicable' || (await passesAlone(group, planned, ctx))) {
      overturned.set(key, {
        outcome: result.outcome,
        reason: `green in a fresh sandbox, but not after the features before it ran in the same tree: ${
          result.reason ?? result.outcome
        }`,
      });
    }
  };

  const sweepInParallel = async (tree: Leftovers, index: number): Promise<void> => {
    if (stray && index > stray.index) {
      return; // Its tree is already known to be wrong.
    }
    const group = groups[index] as HealthyGroup;
    const startedAt = Date.now();
    let sandbox: ProbeSandbox;
    try {
      sandbox = await ctx.source.createRun();
    } catch (error) {
      skipped ??= messageOf(error);
      return;
    }
    let reason: string | undefined;
    try {
      try {
        await applyLeftovers(sandbox.path, tree, blobsOf(ctx.source));
      } catch (error) {
        unreproducible ??= `the used tree could not be reproduced: ${messageOf(error)}`;
        return;
      }
      const left = await runGroup(group, 'sweep', { sandbox, tree }, ctx, (planned, result) =>
        judge(index, planned, result, tree.length === 0),
      );
      if (index + 1 < groups.length) {
        const next = trees[index + 1];
        reason = !next
          ? firstUnknown
          : 'unknown' in left
            ? `${group.feature}: ${left.unknown}`
            : treeId(left.leftovers) === treeId(next)
              ? undefined
              : `${group.feature} left something else behind than on the untouched repo: ${difference(next, left.leftovers)}`;
      }
    } finally {
      if (reason === undefined || (stray && stray.index < index)) {
        await ctx.finish(sandbox, 'sweep', group.feature, startedAt);
      } else {
        const later = stray;
        stray = { index, sandbox, startedAt, reason };
        await finishStray(later);
      }
    }
  };
  const finishStray = async (it: typeof stray): Promise<void> => {
    if (it) {
      await ctx.finish(it.sandbox, 'sweep', (groups[it.index] as HealthyGroup).feature, it.startedAt);
    }
  };

  /** The features from `from` on, one after another in one sandbox: exactly the old sweep. */
  const sweepInSequence = async (from: number, sandbox: ProbeSandbox): Promise<void> => {
    for (let index = from; index < groups.length; index += 1) {
      const verdict = verdicts[index] as (typeof verdicts)[number];
      verdict.failures.clear();
      verdict.overturned.clear();
      for (const planned of (groups[index] as HealthyGroup).probes) {
        await judge(index, planned, await ctx.runProbe(planned, 'sweep', sandbox.path), false);
      }
    }
  };

  let sequentialFrom: HealthySweep['sequentialFrom'];
  try {
    await runPool(
      trees.map((tree, index) => ({
        estimateMs: () => (groups[index] as HealthyGroup).durationMs,
        run: () => sweepInParallel(tree, index),
      })),
      parallelism,
    );
    if (skipped === undefined && unreproducible !== undefined) {
      sequentialFrom = { feature: (groups[0] as HealthyGroup).feature, reason: unreproducible };
      const startedAt = Date.now();
      const sandbox = await ctx.source.createRun();
      try {
        await sweepInSequence(0, sandbox);
      } finally {
        await ctx.finish(sandbox, 'sweep', sequentialFrom.feature, startedAt);
      }
    } else if (skipped === undefined && stray) {
      // Every group before the stray one left the predicted tree, so its sandbox holds the true sequential tree.
      const { index, sandbox, reason } = stray;
      sequentialFrom = { feature: (groups[index + 1] as HealthyGroup).feature, reason };
      await sweepInSequence(index + 1, sandbox);
    }
  } finally {
    await finishStray(stray);
  }
  return {
    ran: skipped === undefined,
    ...(skipped === undefined ? {} : { skipped }),
    failures: verdicts.flatMap(verdict => [...verdict.failures.values()]),
    ...(sequentialFrom ? { sequentialFrom } : {}),
    overturned: new Map(verdicts.flatMap(verdict => [...verdict.overturned])),
  };
}

/**
 * The tree each feature would have met in one shared sandbox. Stops after the first
 * feature whose leftovers are unknown: that one still has a known tree to start from.
 */
function predictTrees(groups: HealthyGroup[]): { trees: Leftovers[]; firstUnknown?: string } {
  const trees: Leftovers[] = [];
  let tree: Leftovers = [];
  for (const group of groups) {
    trees.push(tree);
    if (!group.left || 'unknown' in group.left) {
      const unknown = group.left?.unknown ?? group.setupError?.message ?? 'its probes did not run';
      return { trees, firstUnknown: `${group.feature}: ${unknown}` };
    }
    tree = composeLeftovers(tree, group.left);
  }
  return { trees };
}

async function passesAlone(group: HealthyGroup, planned: PlannedProbe, ctx: HealthyPassContext): Promise<boolean> {
  const startedAt = Date.now();
  const sandbox = await ctx.source.createRun();
  try {
    // The probes before it in its own feature belong to its normal conditions.
    for (const each of group.probes) {
      const result = await ctx.runProbe(each, 'sweep', sandbox.path);
      if (each === planned) {
        return result.outcome === 'passed';
      }
    }
    return false;
  } finally {
    await ctx.finish(sandbox, 'sweep', group.feature, startedAt);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function leftoverStore(source: ProbeSandboxSource): LeftoverStore {
  return { snapshotPath: source.snapshotPath, blobs: blobsOf(source) };
}

function blobsOf(source: ProbeSandboxSource): string {
  return join(source.root, 'leftovers');
}

function difference(expected: Leftovers, actual: Leftovers): string {
  const describe = (entries: Leftovers) => new Map(entries.map(entry => [entry.path, treeId([entry])]));
  const [left, right] = [describe(expected), describe(actual)];
  return listing(
    [...new Set([...left.keys(), ...right.keys()])].filter(path => left.get(path) !== right.get(path)).sort(),
    8,
  );
}

function keyOf(planned: PlannedProbe): string {
  return probeKey(planned.feature, planned.probe.name);
}
