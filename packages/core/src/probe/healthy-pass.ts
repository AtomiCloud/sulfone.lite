import { join } from 'node:path';
import type { ProbeEndSweep, ProbeSweepFailure } from './controls';
import type { AttributeReader } from './extended-attributes';
import {
  applyLeftovers,
  captureLeftovers,
  composeLeftovers,
  describeFreshTree,
  differingPaths,
  learnWriters,
  readTreeState,
  startClock,
  treeId,
  type CapturedTree,
  type FreshTree,
  type Leftovers,
  type LeftoverStore,
} from './leftovers';
import { featureLabel, probeKey, type PlannedProbe } from './matrix';
import { runPool, type PoolLimits } from './pool';
import type { ProbeProcessResult } from './probe-process';
import { ProbeSetupError, type ProbeSandbox, type ProbeSandboxSource } from './sandbox';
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
 *    behind on their very first run, which is the tree the sequential pass showed it.
 *
 * (3) is not assumed. After its probes, each sweep sandbox must hold exactly the tree
 * the next feature was given; by induction the parallel sweep then IS the sequential
 * one. If only the guess was wrong about which feature wrote a path last, the features
 * after it run again, in the right tree. Wherever a feature leaves something else than on its first run, or something that
 * cannot be described, the features after it ALSO run one after another in that same
 * sandbox. A red counts wherever it shows up; only one seen in a tree that can be shown
 * never to have existed is dropped.
 */
export type HealthyGroup = {
  feature: string;
  probes: PlannedProbe[];
  /** Start-pass outcome per probe, keyed by `probeKey`. */
  results: Map<string, ProbeProcessResult>;
  /** What the start pass left behind, with what the sweep learned since; absent when it did not get that far. */
  left?: CapturedTree;
  /** Id of the tree the start pass left behind. */
  leftId?: string;
  /** Its start sandbox, kept because what it left behind cannot be described. */
  kept?: UsedSandbox;
  /** How long its probes had the start sandbox. */
  lengthMs?: number;
  /** How long the start pass took: the estimate for this feature's mutations and its sweep. */
  durationMs?: number;
  /** `setup.post` failed while preparing this group's sandbox: none of its probes ran. */
  setupError?: ProbeSetupError;
};

/** A sandbox in which the features up to and including `index` have run, and why the next ones must run in it. */
type UsedSandbox = { index: number; sandbox: ProbeSandbox; startedAt: number; reason: string };

type HealthyRole = 'baseline' | 'sweep';

export type HealthyPassContext = {
  source: ProbeSandboxSource;
  attributesOf: AttributeReader;
  runProbe(planned: PlannedProbe, role: HealthyRole, sandbox: string): Promise<ProbeProcessResult>;
  /** What the probes run in this sandbox left in its private `/tmp` that no earlier run did. */
  newInTmp(sandbox: ProbeSandbox): Promise<string[]>;
  /** What one of the feature's probes is expected to need at its fullest. */
  memoryMbOf(feature: string): number;
  /** The feature must have the machine to itself. */
  runsAlone(feature: string): boolean;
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

type Verdicts = { failures: Map<string, ProbeSweepFailure>; overturned: Map<string, ProbeProcessResult> };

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

export class HealthyPass {
  private fresh: Promise<FreshTree> | undefined;

  constructor(
    private readonly groups: HealthyGroup[],
    private readonly limits: PoolLimits,
    private readonly ctx: HealthyPassContext,
  ) {}

  /** The start pass of one feature: a fresh sandbox, its probes in order, a record of what they left. */
  async start(group: HealthyGroup): Promise<void> {
    const { ctx } = this;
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
      const ran = await this.runGroup(group, 'baseline', sandbox, [], (planned, result) => {
        group.results.set(keyOf(planned), result);
      });
      group.lengthMs = ran.lengthMs;
      if ('left' in ran) {
        group.left = ran.left;
        group.leftId = treeId(ran.left.leftovers);
      } else {
        const reason = `${group.feature}: ${ran.unknown}`;
        group.kept = { index: this.groups.indexOf(group), sandbox, startedAt, reason };
      }
    } finally {
      group.durationMs = Date.now() - startedAt;
      if (!group.kept) {
        await ctx.finish(sandbox, 'baseline', group.feature, startedAt);
      }
    }
  }

  async sweep(): Promise<HealthySweep> {
    const { groups, ctx } = this;
    /** The tree each feature last ran in, by id. */
    const usedTrees = new Map<number, string>();
    const predicted = groups.map(noVerdicts);
    const real = groups.map(noVerdicts);
    const strays: UsedSandbox[] = [];
    const rerun: Array<{ from: number; reason: string; used?: UsedSandbox }> = [];
    let skipped: string | undefined;

    const sweepInParallel = async (index: number): Promise<void> => {
      const group = groups[index] as HealthyGroup;
      // Predicted only now: with what the features that already finished have shown.
      const tree = predictTrees(groups)[index] as Leftovers;
      usedTrees.set(index, treeId(tree));
      const startedAt = Date.now();
      let sandbox: ProbeSandbox;
      try {
        sandbox = await ctx.source.createRun();
      } catch (error) {
        skipped ??= messageOf(error);
        return;
      }
      let stray: UsedSandbox | undefined;
      try {
        const ran = await this.runGroup(group, 'sweep', sandbox, tree, (planned, result) =>
          this.judge(group, planned, result, tree.length === 0, predicted[index] as Verdicts),
        ).catch(error => {
          if (!(error instanceof IrreproducibleTreeError)) {
            throw error;
          }
          return error;
        });
        if (ran instanceof IrreproducibleTreeError) {
          rerun.push({ from: 0, reason: ran.message });
          return;
        }
        if (index === groups.length - 1) {
          return;
        }
        const reason = 'unknown' in ran ? `${group.feature}: ${ran.unknown}` : differenceFrom(group, tree, ran.left);
        stray = reason === undefined ? undefined : { index, sandbox, startedAt, reason };
      } finally {
        if (stray) {
          strays.push(stray);
        } else {
          await ctx.finish(sandbox, 'sweep', group.feature, startedAt);
        }
      }
    };

    try {
      for (let round = 1; ; round += 1) {
        const todo = predictTrees(groups).flatMap((tree, index) =>
          usedTrees.get(index) === treeId(tree) ? [] : [index],
        );
        if (todo.length === 0 || skipped !== undefined || rerun.length > 0) {
          break;
        }
        if (round > MAX_ROUNDS) {
          rerun.push({ from: 0, reason: 'which feature writes what kept changing' });
          break;
        }
        await runPool(
          todo.map(index => {
            const group = groups[index] as HealthyGroup;
            return {
              alone: ctx.runsAlone(group.feature),
              estimateMs: () => group.durationMs,
              memoryMb: () => ctx.memoryMbOf(group.feature),
              run: () => sweepInParallel(index),
            };
          }),
          this.limits,
        );
      }
      for (const used of [...groups.flatMap(group => group.kept ?? []), ...strays]) {
        rerun.push({ from: used.index + 1, reason: used.reason, used });
      }
      rerun.sort((left, right) => left.from - right.from);
      if (skipped === undefined) {
        // Several features that cannot be reproduced for the same reason need one run from the start, not many.
        const fromStart = rerun.find(each => !each.used);
        const chains = rerun.filter(each => (each.used ? each.from < groups.length : each === fromStart));
        await runPool(
          chains.map(({ from, used }) => ({
            alone: groups.slice(from).some(group => ctx.runsAlone(group.feature)),
            memoryMb: () => Math.max(...groups.slice(from).map(group => ctx.memoryMbOf(group.feature))),
            run: () => this.sweepInSequence(from, used?.sandbox, real),
          })),
          this.limits,
        );
        await this.dropUnreal(predicted, strays);
      }
    } finally {
      for (const { sandbox, startedAt, index } of strays) {
        await ctx.finish(sandbox, 'sweep', (groups[index] as HealthyGroup).feature, startedAt);
      }
      await this.close();
    }
    const first = rerun.find(({ from }) => from < groups.length);
    const all = [...predicted, ...real];
    return {
      ran: skipped === undefined,
      ...(skipped === undefined ? {} : { skipped }),
      failures: [...new Map(all.flatMap(each => [...each.failures])).values()],
      ...(first && skipped === undefined
        ? { sequentialFrom: { feature: (groups[first.from] as HealthyGroup).feature, reason: first.reason } }
        : {}),
      overturned: new Map(all.flatMap(each => [...each.overturned])),
    };
  }

  /** Let go of the start sandboxes that were kept; safe to call twice. */
  async close(): Promise<void> {
    for (const group of this.groups) {
      const { kept } = group;
      group.kept = undefined;
      if (kept) {
        await this.ctx.finish(kept.sandbox, 'baseline', group.feature, kept.startedAt);
      }
    }
  }

  /** One feature's probes, in order, in a new sandbox made to hold `tree`. Returns the tree they leave. */
  private async runGroup(
    group: HealthyGroup,
    role: HealthyRole,
    sandbox: ProbeSandbox,
    tree: Leftovers,
    onResult: (planned: PlannedProbe, result: ProbeProcessResult) => Promise<void> | void,
  ): Promise<{ lengthMs: number } & ({ left: CapturedTree } | { unknown: string })> {
    const { ctx, groups } = this;
    const { attributesOf } = ctx;
    // The first sandbox to get here says what a fresh one looks like.
    this.fresh ??= readTreeState(sandbox.path, attributesOf).then(describeFreshTree);
    const fresh = await this.fresh;
    const store: LeftoverStore = {
      snapshotPath: ctx.source.snapshotPath,
      blobs: join(ctx.source.root, 'leftovers'),
      fresh,
      attributesOf,
    };
    const earlier = role === 'baseline' ? [] : groups.slice(0, groups.indexOf(group));
    const clock = startClock(
      fresh,
      earlier.map(({ feature, lengthMs = 0 }) => ({ feature, lengthMs })),
    );
    try {
      await applyLeftovers(sandbox.path, tree, clock, store);
    } catch (error) {
      throw new IrreproducibleTreeError(`the used tree could not be reproduced: ${messageOf(error)}`);
    }
    const start = await readTreeState(sandbox.path, attributesOf);
    for (const planned of group.probes) {
      await onResult(planned, await ctx.runProbe(planned, role, sandbox.path));
    }
    const lengthMs = Date.now() - clock.runMs;
    try {
      const news = role === 'sweep' ? await ctx.newInTmp(sandbox) : [];
      if (news.length > 0) {
        return { lengthMs, unknown: `left something new in the temporary directory: ${listing(news, 8)}` };
      }
      const { feature } = group;
      return {
        lengthMs,
        left: await captureLeftovers({ sandbox: sandbox.path, start, applied: tree, clock, feature, store }),
      };
    } catch (error) {
      // Whatever cannot be described exactly is never guessed at: the real sandbox is used instead.
      return { lengthMs, unknown: messageOf(error) };
    }
  }

  /** The features from `from` on, one after another in one sandbox: exactly the old sweep. */
  private async sweepInSequence(from: number, used: ProbeSandbox | undefined, verdicts: Verdicts[]): Promise<void> {
    const startedAt = Date.now();
    const sandbox = used ?? (await this.ctx.source.createRun());
    try {
      for (const [index, group] of this.groups.entries()) {
        for (const planned of index >= from ? group.probes : []) {
          const result = await this.ctx.runProbe(planned, 'sweep', sandbox.path);
          await this.judge(group, planned, result, false, verdicts[index] as Verdicts);
        }
      }
    } finally {
      if (!used) {
        await this.ctx.finish(sandbox, 'sweep', (this.groups[from] as HealthyGroup).feature, startedAt);
      }
    }
  }

  private async judge(
    group: HealthyGroup,
    planned: PlannedProbe,
    result: ProbeProcessResult,
    untouched: boolean,
    { failures, overturned }: Verdicts,
  ): Promise<void> {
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
    if (result.outcome === 'inapplicable' || (await this.passesAlone(group, planned))) {
      overturned.set(key, {
        outcome: result.outcome,
        reason: `green in a fresh sandbox, but not after the features before it ran in the same tree: ${
          result.reason ?? result.outcome
        }`,
      });
    }
  }

  /**
   * Take back what was seen only in a tree that never existed: one built from what an
   * earlier feature leaves on the untouched repo although it leaves something else after
   * the features before it. A feature that does not leave the same again on an untouched
   * repo proves nothing of the kind — then its first run was real, and the red stays.
   */
  private async dropUnreal(predicted: Verdicts[], strays: UsedSandbox[]): Promise<void> {
    const firstDoubt = Math.min(...strays.map(stray => stray.index).filter(index => index > 0));
    for (const [index, verdicts] of predicted.entries()) {
      if (index <= firstDoubt || (verdicts.failures.size === 0 && verdicts.overturned.size === 0)) {
        continue;
      }
      const doubted = strays.filter(stray => stray.index > 0 && stray.index < index);
      const unreal = await Promise.all(
        doubted.map(async stray => await this.leavesTheSameAgain(this.groups[stray.index] as HealthyGroup)),
      );
      if (unreal.every(Boolean)) {
        verdicts.failures.clear();
        verdicts.overturned.clear();
      }
    }
  }

  private readonly repeated = new Map<HealthyGroup, Promise<boolean>>();

  private leavesTheSameAgain(group: HealthyGroup): Promise<boolean> {
    const known = this.repeated.get(group);
    if (known) {
      return known;
    }
    const repeat = async (): Promise<boolean> => {
      if (!group.left) {
        return false;
      }
      const startedAt = Date.now();
      const sandbox = await this.ctx.source.createRun();
      try {
        const ran = await this.runGroup(group, 'baseline', sandbox, [], () => undefined);
        return 'left' in ran && treeId(ran.left.leftovers) === group.leftId;
      } finally {
        await this.ctx.finish(sandbox, 'sweep', group.feature, startedAt);
      }
    };
    const result = repeat();
    this.repeated.set(group, result);
    return result;
  }

  private async passesAlone(group: HealthyGroup, planned: PlannedProbe): Promise<boolean> {
    const { ctx } = this;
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
}

class IrreproducibleTreeError extends Error {}

const MAX_ROUNDS = 4;

/** Why the features after this one cannot be taken to have met the tree it really leaves; undefined when they did. */
function differenceFrom(group: HealthyGroup, tree: Leftovers, actual: CapturedTree): string | undefined {
  const { left, feature } = group;
  if (!left) {
    return group.kept?.reason;
  }
  learnWriters(left, tree, actual);
  const expected = composeLeftovers(tree, left);
  return treeId(actual.leftovers) === treeId(expected)
    ? undefined
    : `${feature} left something else behind than on the untouched repo: ${listing(differingPaths(expected, actual.leftovers), 8)}`;
}

/**
 * The tree each feature would have met in one shared sandbox. One whose leftovers cannot
 * be described is left out here; its real sandbox is used on top (`HealthyGroup.kept`).
 */
function predictTrees(groups: HealthyGroup[]): Leftovers[] {
  const trees: Leftovers[] = [];
  let tree: Leftovers = [];
  for (const group of groups) {
    trees.push(tree);
    tree = group.left ? composeLeftovers(tree, group.left) : tree;
  }
  return trees;
}

function noVerdicts(): Verdicts {
  return { failures: new Map(), overturned: new Map() };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function keyOf(planned: PlannedProbe): string {
  return probeKey(planned.feature, planned.probe.name);
}
