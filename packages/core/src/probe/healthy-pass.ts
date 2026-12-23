import { basename, join } from 'node:path';
import type { ProbeEndSweep, ProbeSweepFailure } from './controls';
import {
  applyLeftovers,
  captureLeftovers,
  composeLeftovers,
  readTreeState,
  treeId,
  type Leftovers,
  type LeftoverStore,
  type TreeState,
} from './leftovers';
import { featureLabel, probeKey, type PlannedProbe } from './matrix';
import { runPool, type PoolPause, type PoolTask } from './pool';
import type { ProbeProcessResult } from './probe-process';
import { ProbeSetupError, type ProbeSandbox, type ProbeSandboxSource } from './sandbox';
import { sharedCommandSettled, writeSharedStart, type SharedCommandAccess } from './shared-command';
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
export type HealthyGroup = {
  feature: string;
  probes: PlannedProbe[];
  /** Start-pass outcome per probe, keyed by `probeKey`. */
  results: Map<string, ProbeProcessResult>;
  /** What the start pass left behind, or why that cannot be reproduced. */
  left?: Leftovers | { unknown: string };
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
  timeoutOf(planned: PlannedProbe): number;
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
export function healthyStartTask(group: HealthyGroup, ctx: HealthyPassContext): PoolTask {
  let sequence: ProbeSequence | undefined;
  return {
    run: async () => {
      if (!sequence) {
        const startedAt = Date.now();
        try {
          const sandbox = await ctx.source.createRun();
          sequence = { group, role: 'baseline', sandbox, startedAt, tree: [], next: 0 };
        } catch (error) {
          if (!(error instanceof ProbeSetupError)) {
            throw error;
          }
          group.setupError = error;
          group.left = { unknown: error.message };
          return undefined;
        }
      }
      const { sandbox, startedAt } = sequence;
      let pause: PoolPause | undefined;
      try {
        pause = await advance(sequence, ctx, (planned, result) => {
          group.results.set(keyOf(planned), result);
        });
        if (!pause) {
          group.left = await leftoversOf(sequence, ctx);
        }
      } finally {
        if (!pause) {
          group.durationMs = Date.now() - startedAt;
          await ctx.finish(sandbox, 'baseline', group.feature, startedAt);
        }
      }
      return pause;
    },
  };
}

/** One feature's probes, in order, in one sandbox — resumable, because a probe may have to wait. */
type ProbeSequence = {
  group: HealthyGroup;
  role: HealthyRole;
  sandbox: ProbeSandbox;
  startedAt: number;
  /** The leftovers the sandbox was given on top of the snapshot. */
  tree: Leftovers;
  /** The sandbox as its first probe found it. */
  start?: TreeState;
  share?: SharedCommandAccess;
  next: number;
};

/** Slack past a probe's own timeout before a wait for somebody else's command is given up. */
const SHARED_WAIT_SLACK_MS = 15_000;

/** Run the remaining probes; a returned pause means the next one could not start yet. */
async function advance(
  sequence: ProbeSequence,
  ctx: HealthyPassContext,
  onResult: (planned: PlannedProbe, result: ProbeProcessResult) => Promise<void> | void,
): Promise<PoolPause | undefined> {
  const { group, role, sandbox, tree } = sequence;
  if (!sequence.start) {
    sequence.start = await readTreeState(sandbox.path);
    // `setup.post` runs separately in every sandbox, so two of them are never provably the same.
    if (ctx.shareCommands && !ctx.source.hasPostSetup) {
      const shared = join(ctx.source.root, 'shared');
      const startPath = join(shared, 'start', `${basename(sandbox.path)}.json`);
      const start = { state: sequence.start, applied: tree, store: leftoverStore(ctx.source) };
      if (await writeSharedStart(startPath, start)) {
        // Per pass: the end sweep must run everything again.
        sequence.share = { dir: join(shared, role), startPath, probe: '' };
      }
    }
  }
  for (; sequence.next < group.probes.length; sequence.next += 1) {
    const planned = group.probes[sequence.next] as PlannedProbe;
    const { share } = sequence;
    const probe = `${group.feature}/${planned.probe.name}`;
    const result = await ctx.runProbe(planned, role, sandbox.path, share && { ...share, probe });
    const key = result.waitingFor;
    if (share && key !== undefined) {
      const giveUpAt = Date.now() + ctx.timeoutOf(planned) + SHARED_WAIT_SLACK_MS;
      return {
        ready: async () => {
          if (await sharedCommandSettled(share.dir, key)) {
            return true;
          }
          if (Date.now() < giveUpAt) {
            return false;
          }
          sequence.share = undefined;
          return true;
        },
      };
    }
    await onResult(planned, result);
  }
  return undefined;
}

export async function runHealthySweep(
  groups: HealthyGroup[],
  parallelism: number,
  ctx: HealthyPassContext,
): Promise<HealthySweep> {
  const { trees, firstUnknown } = predictTrees(groups);
  const failures = new Map<string, ProbeSweepFailure>();
  const overturned = new Map<string, ProbeProcessResult>();
  /** Sweep sandboxes (by group index) whose final tree is not the one the next feature was given. */
  const unpredicted = new Map<number, { sandbox: ProbeSandbox; startedAt: number; reason: string }>();
  let unreproducible: string | undefined;
  let skipped: string | undefined;

  const judge = async (group: HealthyGroup, planned: PlannedProbe, result: ProbeProcessResult, untouched: boolean) => {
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
    if (!untouched && (result.outcome === 'inapplicable' || (await passesAlone(group, planned, ctx)))) {
      overturned.set(key, {
        outcome: result.outcome,
        reason: `green in a fresh sandbox, but not after the features before it ran in the same tree: ${
          result.reason ?? result.outcome
        }`,
      });
    }
  };

  const openInPredictedTree = async (group: HealthyGroup, tree: Leftovers): Promise<ProbeSequence | undefined> => {
    const startedAt = Date.now();
    let sandbox;
    try {
      sandbox = await ctx.source.createRun();
    } catch (error) {
      skipped ??= messageOf(error);
      return undefined;
    }
    try {
      await applyLeftovers(sandbox.path, tree, blobsOf(ctx.source));
    } catch (error) {
      unreproducible ??= `the used tree could not be reproduced: ${messageOf(error)}`;
      await ctx.finish(sandbox, 'sweep', group.feature, startedAt);
      return undefined;
    }
    return { group, role: 'sweep', sandbox, startedAt, tree, next: 0 };
  };

  const sweepTask = (tree: Leftovers, index: number): PoolTask => {
    const group = groups[index] as HealthyGroup;
    let sequence: ProbeSequence | undefined;
    return {
      estimateMs: () => group.durationMs,
      run: async () => {
        sequence ??= await openInPredictedTree(group, tree);
        return sequence && sweepInParallel(sequence, index);
      },
    };
  };

  const sweepInParallel = async (sequence: ProbeSequence, index: number): Promise<PoolPause | undefined> => {
    const { group, sandbox, startedAt, tree } = sequence;
    let reason: string | undefined;
    let pause: PoolPause | undefined;
    try {
      pause = await advance(sequence, ctx, (planned, result) => judge(group, planned, result, tree.length === 0));
      if (!pause && index + 1 < groups.length) {
        const next = trees[index + 1];
        const left = await leftoversOf(sequence, ctx);
        reason = !next
          ? firstUnknown
          : 'unknown' in left
            ? left.unknown
            : treeId(left) === treeId(next)
              ? undefined
              : `${group.feature} left something else behind than on the untouched repo: ${difference(next, left)}`;
      }
    } finally {
      if (pause) {
        // Nothing to clean up: the sandbox is still waiting for its next probe.
      } else if (reason === undefined) {
        await ctx.finish(sandbox, 'sweep', group.feature, startedAt);
      } else {
        unpredicted.set(index, { sandbox, startedAt, reason });
      }
    }
    return pause;
  };

  /** The features from `from` on, one after another in one sandbox: exactly the old sweep. */
  const sweepInSequence = async (from: number, sandbox: ProbeSandbox): Promise<void> => {
    for (const group of groups.slice(from)) {
      for (const planned of group.probes) {
        await judge(group, planned, await ctx.runProbe(planned, 'sweep', sandbox.path), false);
      }
    }
  };

  let sequentialFrom: HealthySweep['sequentialFrom'];
  try {
    await runPool(trees.map(sweepTask), parallelism);
    if (skipped === undefined && unreproducible !== undefined) {
      sequentialFrom = { feature: (groups[0] as HealthyGroup).feature, reason: unreproducible };
      const startedAt = Date.now();
      const sandbox = await ctx.source.createRun();
      try {
        await sweepInSequence(0, sandbox);
      } finally {
        await ctx.finish(sandbox, 'sweep', sequentialFrom.feature, startedAt);
      }
    } else if (skipped === undefined && unpredicted.size > 0) {
      // Every sandbox before the first unpredicted one matched, so that one holds the true sequential tree.
      const index = Math.min(...unpredicted.keys());
      const { sandbox, reason } = unpredicted.get(index) as { sandbox: ProbeSandbox; reason: string };
      sequentialFrom = { feature: (groups[index + 1] as HealthyGroup).feature, reason };
      await sweepInSequence(index + 1, sandbox);
    }
  } finally {
    for (const [index, { sandbox, startedAt }] of unpredicted) {
      await ctx.finish(sandbox, 'sweep', (groups[index] as HealthyGroup).feature, startedAt);
    }
  }
  return {
    ran: skipped === undefined,
    ...(skipped === undefined ? {} : { skipped }),
    failures: [...failures.values()],
    ...(sequentialFrom ? { sequentialFrom } : {}),
    overturned,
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
      return { trees, firstUnknown: `${group.feature}: ${group.left?.unknown ?? 'no start pass'}` };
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

async function leftoversOf(
  { sandbox, start, tree }: ProbeSequence,
  ctx: HealthyPassContext,
): Promise<Leftovers | { unknown: string }> {
  try {
    return await captureLeftovers({
      root: sandbox.path,
      start: start as TreeState,
      applied: tree,
      store: leftoverStore(ctx.source),
    });
  } catch (error) {
    // Whatever cannot be described exactly is never guessed at: the sweep keeps the real sandbox instead.
    return { unknown: messageOf(error) };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function leftoverStore(source: ProbeSandboxSource): LeftoverStore {
  return { snapshotPath: source.snapshotPath, blobs: blobsOf(source), snapshotIsStart: !source.hasPostSetup };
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
