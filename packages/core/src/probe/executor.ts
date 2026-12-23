import { mkdir } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import type { ProbeVerdict, ProbeVerdictReason } from '@cyanprint/contracts';
import { markEngineRunDirRetained } from '@cyanprint/contracts/run-dir';
import {
  buildRunDetails,
  identifyCode,
  type ProbeExecutionSpan,
  type ProbeRole,
  type ProbeRunDetails,
} from './run-details';
import {
  gitTextOrUndefined,
  ProbeSetupError,
  prepareProbeSandboxSource,
  type ProbeSandbox,
  type ProbeSandboxSource,
} from './sandbox';
import { runProbeInSubprocess, type ProbeOutcome, type ProbeProcessResult } from './probe-process';
import {
  buildProbeMatrix,
  featureLabel,
  mergeProbeRunConfig,
  probeKey,
  type PlannedProbe,
  type ProbeRunPlan,
  type ResolvedFeatureProbes,
} from './matrix';
import {
  NOTHING_TO_SWEEP,
  settleEndSweep,
  type ProbeControlsMode,
  type ProbeControlsRecord,
  type ProbeEndSweep,
  type ProbeHashGuard,
  type ProbeSweepFailure,
} from './controls';
import { attributeReader } from './extended-attributes';
import { groupByFeature, HealthyPass, type HealthyGroup } from './healthy-pass';
import { availableMemoryMb, FootprintMeter } from './footprint';
import { runPool, type PoolLimits, type PoolTask } from './pool';
import { PrivateTmp } from './private-tmp';
import { captureTreeIntegrity, describeTreeIntegrityDifference, type TreeIntegrity } from './tree-integrity';

/** Engine default per-probe timeout (FR10); per-probe `timeoutMs` overrides it. */
export const DEFAULT_PROBE_TIMEOUT_MS = 120_000;

/**
 * Engine default timeout for each `setup.pre`/`setup.post` command. Longer than the
 * per-probe default: setup is where dependency installs and builds live, and it is
 * not a probe's gate budget.
 */
export const DEFAULT_SETUP_TIMEOUT_MS = 600_000;

/**
 * Timeout for each setup command: an explicit `setupTimeoutMs`, otherwise the
 * setup default — raised to the engine `--timeout` when that is longer, so a
 * user who widened the budget for a slow setup is not capped at the default.
 */
export function resolveSetupTimeoutMs(options: ProbeExecutionOptions, defaultTimeoutMs: number): number {
  return options.setupTimeoutMs ?? Math.max(DEFAULT_SETUP_TIMEOUT_MS, defaultTimeoutMs);
}

/** Share of the available memory the matrix may plan with: probes are measured by sampling, which misses spikes. */
const MEMORY_SHARE = 0.75;

/** What a probe is taken to need until its feature has been measured once: one Nix evaluation. */
const UNKNOWN_PROBE_MEMORY_MB = 1_024;

function defaultMemoryLimitMb(): number | undefined {
  const available = availableMemoryMb();
  return available === undefined ? undefined : Math.floor(available * MEMORY_SHARE);
}

/** Where every probe run of one matrix leaves what it cost. */
type ProbeMeasurement = {
  spans: ProbeExecutionSpan[];
  /** Where runner processes leave their notes for the report. */
  notesDir: string;
  meter: FootprintMeter;
  /** Highest memory seen so far, by feature: what its next probe is expected to need. */
  peaks: Map<string, number>;
  /** Absent when the probes share the machine's `/tmp`. */
  privateTmp?: PrivateTmp;
};

export type ProbeExecutionOptions = {
  /**
   * Concurrent runs. Default = min(number of runs, os.availableParallelism()) —
   * the machine maximum, never all-runs-at-once on matrices larger than the core
   * count, which also bounds peak sandbox disk to ≈ parallelism × repo size.
   * An explicit value overrides in either direction. `1` is the exact reference: one
   * thing at a time, every healthy probe in one shared sandbox, the machine's own `/tmp`.
   */
  parallelism?: number;
  /** Engine-level default per-probe timeout override (per-probe values still win). */
  timeoutMs?: number;
  /** Timeout for each `setup.pre`/`setup.post` command (default: the larger of {@link DEFAULT_SETUP_TIMEOUT_MS} and `timeoutMs`). */
  setupTimeoutMs?: number;
  /** Retain run sandboxes and the snapshot instead of removing them (NFC3). */
  keepSandboxes?: boolean;
  /** Parent directory for the engine-managed sandbox tree. */
  sandboxRoot?: string;
  /**
   * Most memory the probes running at once may be expected to need together. Defaults to
   * a share of what the machine, or the container, has available when the matrix starts.
   */
  maxMemoryMb?: number;
  /** How mutations are validated (default `full`); see {@link ProbeControlsMode}. */
  controls?: ProbeControlsMode;
};

export type ProbeRunRecord = {
  runIndex: number;
  kind: 'baseline' | 'mutation' | 'sweep';
  mutation?: { feature: string; probe: string };
  /** Whose healthy probes ran here, when each feature had a sandbox of its own. */
  feature?: string;
  /** Present only when `keepSandboxes` retained the run's sandbox. */
  sandboxPath?: string;
  startedAt: number;
  endedAt: number;
};

export type ProbeMatrixExecution = {
  /** Verdict per probe, keyed by `probeKey(feature, probe.name)`. */
  verdicts: Map<string, ProbeVerdict>;
  /** Required provenance for every `broken`/`invalid` verdict. */
  reasons: Map<string, ProbeVerdictReason>;
  runs: ProbeRunRecord[];
  spans: ProbeExecutionSpan[];
  /** The retained snapshot path (only when `keepSandboxes`). */
  snapshotPath?: string;
  /** How the mutations were validated, and whether the ledger may be trusted. */
  controls: ProbeControlsRecord;
  details: ProbeRunDetails;
};

/**
 * Execute the full run matrix for a resolved feature set: runs in parallel,
 * probes within a run sequential, one fresh snapshot-forked sandbox per run,
 * per-probe timeouts enforced by isolated-subprocess process-tree kill, and
 * conservative attribution of red in-run controls (FR7/FR9/FR10). Every probe
 * runs in its own child process (see `probe-process.ts`) — there is no in-process
 * execution path, so the timeout is an absolute external boundary.
 */
export async function executeProbeMatrix(args: {
  repoPath: string;
  features: ResolvedFeatureProbes[];
  options?: ProbeExecutionOptions;
}): Promise<ProbeMatrixExecution> {
  const startedAt = Date.now();
  const options = args.options ?? {};
  const runs = buildProbeMatrix(args.features);
  const config = mergeProbeRunConfig(args.features);
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  const parallelism = options.parallelism ?? availableParallelism();
  const memoryLimitMb = options.maxMemoryMb ?? defaultMemoryLimitMb();
  const limits: PoolLimits = { parallelism, memoryMb: memoryLimitMb };
  const code = await identifyCode(args.features);
  const controls: ProbeControlsRecord = { mode: options.controls ?? 'full', ledger: 'trusted', hashGuards: [] };

  let source;
  try {
    source = await prepareProbeSandboxSource({
      repoPath: args.repoPath,
      sandbox: config.sandbox,
      setup: config.setup,
      sandboxRoot: options.sandboxRoot,
      commandTimeoutMs: resolveSetupTimeoutMs(options, defaultTimeoutMs),
    });
  } catch (error) {
    if (error instanceof ProbeSetupError) {
      // setup.pre failed: every run is affected, so every probe is `broken`.
      const verdicts = allBrokenVerdicts(runs);
      const reason = setupReason(error);
      if (controls.mode !== 'full') {
        // Every verdict is already `broken`: there is nothing left for a sweep to vouch for.
        controls.endSweep = {
          runIndex: runs.length,
          ran: false,
          skipped: `setup.pre failed: ${error.message}`,
          failures: [],
        };
      }
      return {
        verdicts,
        reasons: new Map([...verdicts.keys()].map(key => [key, reason])),
        runs: [],
        spans: [],
        controls,
        details: await buildRunDetails({
          features: args.features,
          spans: [],
          startedAt,
          parallelism,
          memoryLimitMb,
          setupMs: Date.now() - startedAt,
          code,
        }),
      };
    }
    throw error;
  }

  const verdicts = new Map<string, ProbeVerdict>();
  const reasons = new Map<string, ProbeVerdictReason>();
  const spans: ProbeExecutionSpan[] = [];
  const runRecords: ProbeRunRecord[] = [];
  const baseline = createBaselineLedger();
  let endSweepMs: number | undefined;
  let trackedTree: string | undefined;
  const notesDir = join(source.root, 'notes');
  const meter = new FootprintMeter();
  const peaks = new Map<string, number>();
  const oneByOne = parallelism <= 1;
  const tmp = oneByOne ? { unavailable: 'one probe at a time' } : await PrivateTmp.open(source.root, runs.length + 1);
  const privateTmp = tmp instanceof PrivateTmp ? tmp : undefined;
  const setupMs = Date.now() - startedAt;
  const measured = new Set<string>();
  const memoryMbOf = (feature: string): number => {
    const peak = peaks.get(feature) ?? 0;
    // One small probe says nothing about the feature's next one, and `setup.post` is not measured.
    return measured.has(feature) && !source.hasPostSetup ? peak : Math.max(peak, UNKNOWN_PROBE_MEMORY_MB);
  };
  // Every feature's healthy probes may run in one of these: next to a mutation as controls, or as the baseline.
  const widestMemoryMb = (): number =>
    Math.max(0, ...args.features.map(({ feature }) => memoryMbOf(featureLabel(feature))));
  const measure: ProbeMeasurement = { spans, notesDir, meter, peaks, privateTmp };
  const alone = new Set(
    args.features.flatMap(({ definition, feature }) => (definition.runsAlone ? [featureLabel(feature)] : [])),
  );
  const runTask = (run: ProbeRunPlan, runIndex: number): PoolTask => ({
    // Any other feature's healthy probes may run in it too, except for a `sweep-only` mutation.
    alone:
      run.kind === 'mutation' && controls.mode === 'sweep-only'
        ? alone.has(featureLabel(run.mutation.feature))
        : alone.size > 0,
    memoryMb: () =>
      run.kind === 'mutation' && controls.mode === 'sweep-only'
        ? memoryMbOf(featureLabel(run.mutation.feature))
        : widestMemoryMb(),
    run: async () => {
      const startedAt = Date.now();
      const record = await executeRun({
        source,
        run,
        runIndex,
        defaultTimeoutMs,
        verdicts,
        reasons,
        measure,
        options,
        controls,
        baseline,
      });
      runRecords.push({ ...record, runIndex, kind: run.kind, startedAt, endedAt: Date.now() });
    },
  });
  try {
    await mkdir(notesDir, { recursive: true });
    trackedTree = (await gitTextOrUndefined(source.snapshotPath, ['rev-parse', 'HEAD^{tree}']))?.trim();
    const groups = groupByFeature(runs.flatMap(run => (run.kind === 'baseline' ? run.baselines : [])));
    const attributesOf = attributeReader();
    const inOneSandbox = oneByOne
      ? 'one probe at a time was asked for'
      : source.hasPostSetup
        ? '`setup.post` makes every sandbox different'
        : attributesOf
          ? undefined
          : `extended attributes cannot be read on ${process.platform}`;
    if (controls.mode === 'full') {
      await runPool(runs.map(runTask), limits);
    } else if (groups.length === 0 || !runs.some(run => run.kind === 'mutation')) {
      await runPool(runs.map(runTask), limits);
      settleEndSweep(controls, { runIndex: runs.length, ran: false, skipped: NOTHING_TO_SWEEP, failures: [] });
    } else if (inOneSandbox !== undefined || !attributesOf) {
      await runPool(runs.map(runTask), limits);
      privateTmp?.publish();
      const sweepStartedAt = Date.now();
      const sweep = await sweepInOneSandbox({ source, groups, runs, defaultTimeoutMs, measure, options, runRecords });
      endSweepMs = Date.now() - sweepStartedAt;
      settleEndSweep(controls, { ...sweep, inOneSandbox });
    } else {
      // The end sweep vouches for the mutations, so the healthy probes need not share one
      // sandbox to do it: they run feature by feature, in parallel (see `healthy-pass.ts`).
      const pass = new HealthyPass(groups, limits, {
        source,
        attributesOf,
        newInTmp: async sandbox => (await privateTmp?.news(sandbox.path, attributesOf)) ?? [],
        runsAlone: feature => alone.has(feature),
        runProbe: (planned, role, sandbox) =>
          executeProbe(planned, role, {
            runIndex: role === 'sweep' ? runs.length : 0,
            sandbox,
            defaultTimeoutMs,
            measure,
          }),
        memoryMbOf,
        finish: async (sandbox, kind, feature, startedAt) => {
          runRecords.push({
            runIndex: kind === 'sweep' ? runs.length : 0,
            kind,
            feature,
            ...(options.keepSandboxes ? { sandboxPath: sandbox.path } : {}),
            startedAt,
            endedAt: Date.now(),
          });
          if (!options.keepSandboxes) {
            await sandbox.dispose();
          }
        },
      });
      const tasks: PoolTask[] = groups.map(group => ({
        alone: alone.has(group.feature),
        memoryMb: () => memoryMbOf(group.feature),
        run: async () => {
          await pass.start(group);
          if (peaks.has(group.feature)) {
            measured.add(group.feature);
          }
        },
      }));
      for (const [runIndex, run] of runs.entries()) {
        if (run.kind === 'mutation') {
          // The healthy probes go first, so by now most features have shown how long their gate takes.
          const own = groups.find(group => group.feature === featureLabel(run.mutation.feature));
          tasks.push({ ...runTask(run, runIndex), stage: 1, estimateMs: () => own?.durationMs });
        }
      }
      await runPool(tasks, limits);
      // Only now: a sweep that starts before the last mutation ended vouches for nothing.
      privateTmp?.publish();
      const sweepStartedAt = Date.now();
      const { overturned, ...sweep } = await pass.sweep();
      endSweepMs = Date.now() - sweepStartedAt;
      for (const [key, result] of overturned) {
        for (const group of groups) {
          if (group.results.has(key)) {
            group.results.set(key, result);
          }
        }
      }
      settleEndSweep(controls, { runIndex: runs.length, ...sweep });
      settleBaselineVerdicts(healthyOutcomes(groups), { verdicts, reasons, baseline });
    }
  } finally {
    meter.stop();
    if (options.keepSandboxes) {
      // Retained sandboxes are evidence for a human to read after this process is gone,
      // so mark them: the run-dir reaper treats an unmarked root whose owner has exited
      // as abandoned state and would otherwise delete exactly what NFC3 kept.
      await markEngineRunDirRetained(source.root);
    } else {
      await source.dispose();
    }
  }
  for (const settle of baseline.undecided) {
    settle();
  }
  downgradeCaughtAgainstRedBaselines(runs, baseline, verdicts, reasons);
  runRecords.sort((left, right) => left.runIndex - right.runIndex);
  return {
    verdicts,
    reasons,
    runs: runRecords,
    spans,
    snapshotPath: options.keepSandboxes ? source.snapshotPath : undefined,
    controls,
    details: await buildRunDetails({
      features: args.features,
      spans,
      startedAt,
      parallelism,
      memoryLimitMb,
      footprint: meter.total(),
      setupMs,
      endSweepMs,
      sharedTmp: 'unavailable' in tmp ? tmp.unavailable : undefined,
      trackedTree,
      code,
    }),
  };
}

/** Every healthy probe with its start-pass result; a feature whose sandbox never got ready failed as a whole. */
function healthyOutcomes(groups: HealthyGroup[]): BaselineOutcome[] {
  return groups.flatMap(group =>
    group.probes.map((planned): BaselineOutcome => {
      const result = group.results.get(probeKey(planned.feature, planned.probe.name));
      return group.setupError || !result
        ? {
            planned,
            result: { outcome: 'engine-failed', reason: group.setupError?.message },
            reason: group.setupError && setupReason(group.setupError),
          }
        : { planned, result };
    }),
  );
}

/** The reference sweep: every healthy probe once more, in order, in one fresh sandbox. */
async function sweepInOneSandbox(args: {
  source: ProbeSandboxSource;
  groups: HealthyGroup[];
  runs: ProbeRunPlan[];
  defaultTimeoutMs: number;
  measure: ProbeMeasurement;
  options: ProbeExecutionOptions;
  runRecords: ProbeRunRecord[];
}): Promise<ProbeEndSweep> {
  const { source, groups, defaultTimeoutMs, measure, options } = args;
  const runIndex = args.runs.length;
  const startedAt = Date.now();
  let sandbox: ProbeSandbox;
  try {
    sandbox = await source.createRun();
  } catch (error) {
    return { runIndex, ran: false, skipped: error instanceof Error ? error.message : String(error), failures: [] };
  }
  const failures: ProbeSweepFailure[] = [];
  try {
    for (const planned of groups.flatMap(group => group.probes)) {
      const result = await executeProbe(planned, 'sweep', {
        runIndex,
        sandbox: sandbox.path,
        defaultTimeoutMs,
        measure,
      });
      if (baselineVerdict(result.outcome) === 'broken') {
        failures.push({
          feature: featureLabel(planned.feature),
          probe: planned.probe.name,
          reason: result.reason ?? result.outcome,
        });
      }
    }
  } finally {
    if (!options.keepSandboxes) {
      await sandbox.dispose();
    }
  }
  args.runRecords.push({
    runIndex,
    kind: 'sweep',
    ...(options.keepSandboxes ? { sandboxPath: sandbox.path } : {}),
    startedAt,
    endedAt: Date.now(),
  });
  return { runIndex, ran: true, failures };
}

async function executeRun(args: {
  source: ProbeSandboxSource;
  run: ProbeRunPlan;
  runIndex: number;
  defaultTimeoutMs: number;
  verdicts: Map<string, ProbeVerdict>;
  reasons: Map<string, ProbeVerdictReason>;
  measure: ProbeMeasurement;
  options: ProbeExecutionOptions;
  controls: ProbeControlsRecord;
  baseline: BaselineLedger;
}): Promise<{ mutation?: { feature: string; probe: string }; sandboxPath?: string }> {
  const { run, runIndex, defaultTimeoutMs, verdicts, measure, baseline } = args;
  const mutationLabel =
    run.kind === 'mutation'
      ? { feature: `${run.mutation.feature.template}#${run.mutation.feature.name}`, probe: run.mutation.probe.name }
      : undefined;

  let sandbox;
  try {
    sandbox = await args.source.createRun();
  } catch (error) {
    if (error instanceof ProbeSetupError) {
      // setup.post failed: this run is affected — every probe it carries is `broken`.
      for (const planned of plannedProbesOf(run)) {
        const key = probeKey(planned.feature, planned.probe.name);
        verdicts.set(key, 'broken');
        args.reasons.set(key, setupReason(error));
      }
      return { mutation: mutationLabel };
    }
    throw error;
  }

  try {
    if (run.kind === 'baseline') {
      await executeBaselineRun(run, {
        runIndex,
        sandbox: sandbox.path,
        defaultTimeoutMs,
        verdicts,
        reasons: args.reasons,
        measure,
        baseline,
      });
    } else {
      const integrity = args.controls.mode === 'hash-sweep' ? await fingerprint(sandbox.path) : undefined;
      await executeMutationRun(run, {
        runIndex,
        sandbox: sandbox.path,
        defaultTimeoutMs,
        verdicts,
        reasons: args.reasons,
        measure,
        baseline,
        controls: args.controls,
        integrity,
      });
    }
  } finally {
    if (!args.options.keepSandboxes) {
      await sandbox.dispose();
    }
  }
  return { mutation: mutationLabel, sandboxPath: args.options.keepSandboxes ? sandbox.path : undefined };
}

type ProbeContext = {
  runIndex: number;
  sandbox: string;
  defaultTimeoutMs: number;
  measure: ProbeMeasurement;
};

type RunContext = ProbeContext & {
  verdicts: Map<string, ProbeVerdict>;
  reasons: Map<string, ProbeVerdictReason>;
  baseline: BaselineLedger;
};

type MutationContext = RunContext & {
  controls: ProbeControlsRecord;
  /** The pre-mutation fingerprint (`hash-sweep` only), or why there is none. */
  integrity?: TreeIntegrity | { unavailable: string };
};

async function fingerprint(sandbox: string, ignoredRoots?: string[]): Promise<TreeIntegrity | { unavailable: string }> {
  try {
    return await captureTreeIntegrity(sandbox, { ignoredRoots });
  } catch (error) {
    return { unavailable: error instanceof Error ? error.message : String(error) };
  }
}

/** Did this mutation put its sandbox back byte for byte? Anything but a proven yes needs the full controls. */
async function evaluateHashGuard(
  run: Extract<ProbeRunPlan, { kind: 'mutation' }>,
  ctx: MutationContext,
): Promise<ProbeHashGuard> {
  const startedAt = Date.now();
  const before = ctx.integrity ?? { unavailable: 'no pre-mutation fingerprint was taken' };
  const after = 'unavailable' in before ? before : await fingerprint(ctx.sandbox, before.skippedIgnoredRoots);
  const conclusion: Pick<ProbeHashGuard, 'tree' | 'difference'> =
    'unavailable' in before
      ? { tree: 'unavailable', difference: before.unavailable }
      : 'unavailable' in after
        ? { tree: 'unavailable', difference: after.unavailable }
        : after.digest === before.digest
          ? { tree: 'clean' }
          : { tree: 'dirty', difference: describeTreeIntegrityDifference(before, after) };
  return {
    runIndex: ctx.runIndex,
    mutation: { feature: featureLabel(run.mutation.feature), probe: run.mutation.probe.name },
    ...conclusion,
    durationMs: Date.now() - startedAt,
  };
}

/** What the healthy probes showed, for the mutation verdicts that depend on it. */
type BaselineLedger = {
  /** Raw outcome of each baseline probe, keyed by `probeKey`. */
  outcomes: Map<string, ProbeOutcome>;
  /** Features (`template#name`) with at least one baseline that failed on its own. */
  redFeatures: Map<string, ProbeVerdictReason>;
  /** Mutation verdicts that hang on a baseline outcome, settled once the whole matrix has finished. */
  undecided: Array<() => void>;
};

function createBaselineLedger(): BaselineLedger {
  return { outcomes: new Map(), redFeatures: new Map(), undecided: [] };
}

/**
 * A mutation that went red proves nothing when the SAME feature's own baseline was
 * already red: the gate was failing before the sabotage, so `caught` is a false
 * proof. Land those on `broken` (`baseline_failed`) — a red baseline is a failure
 * outside the experiment.
 */
function downgradeCaughtAgainstRedBaselines(
  runs: ProbeRunPlan[],
  baseline: BaselineLedger,
  verdicts: Map<string, ProbeVerdict>,
  reasons: Map<string, ProbeVerdictReason>,
): void {
  for (const run of runs) {
    if (run.kind !== 'mutation') {
      continue;
    }
    const key = probeKey(run.mutation.feature, run.mutation.probe.name);
    const red = baseline.redFeatures.get(featureLabel(run.mutation.feature));
    if (red && verdicts.get(key) === 'caught') {
      verdicts.set(key, 'broken');
      reasons.set(key, {
        category: 'baseline_failed',
        message: `its feature's own baseline was already red, so the gate going red proves nothing: ${red.message}`,
      });
    }
  }
}

/**
 * The baseline run: every feature's baseline probes against the untouched
 * snapshot. A broken baseline (author failure, sandbox-op failure, or timeout)
 * marks the WHOLE run untrusted: every probe in it is reported `broken` (FR7 —
 * ambiguity always lands on `broken`). `invalid` baselines assert nothing but do
 * not untrust the run.
 */
async function executeBaselineRun(run: Extract<ProbeRunPlan, { kind: 'baseline' }>, ctx: RunContext): Promise<void> {
  const outcomes: BaselineOutcome[] = [];
  for (const planned of run.baselines) {
    outcomes.push({ planned, result: await executeProbe(planned, 'baseline', ctx) });
  }
  settleBaselineVerdicts(outcomes, ctx);
}

type BaselineOutcome = {
  planned: PlannedProbe;
  result: ProbeProcessResult;
  /** Overrides the reason derived from `result` when the probe never got to run. */
  reason?: ProbeVerdictReason;
};

function settleBaselineVerdicts(
  outcomes: BaselineOutcome[],
  ctx: Pick<RunContext, 'verdicts' | 'reasons' | 'baseline'>,
): void {
  const failures = outcomes.filter(({ result }) => baselineVerdict(result.outcome) === 'broken');
  for (const { planned, result, reason } of outcomes) {
    ctx.baseline.outcomes.set(probeKey(planned.feature, planned.probe.name), result.outcome);
    const label = featureLabel(planned.feature);
    if (baselineVerdict(result.outcome) === 'broken' && !ctx.baseline.redFeatures.has(label)) {
      ctx.baseline.redFeatures.set(label, reason ?? outcomeReason(result, 'baseline_failed'));
    }
  }
  for (const { planned, result, reason } of outcomes) {
    const key = probeKey(planned.feature, planned.probe.name);
    const verdict = baselineVerdict(result.outcome);
    const finalVerdict = failures.length > 0 && verdict === 'proven' ? 'broken' : verdict;
    ctx.verdicts.set(key, finalVerdict);
    if (finalVerdict === 'invalid') {
      ctx.reasons.set(key, outcomeReason(result));
    } else if (verdict === 'broken') {
      ctx.reasons.set(key, reason ?? outcomeReason(result, 'baseline_failed'));
    } else if (finalVerdict === 'broken') {
      ctx.reasons.set(key, {
        category: 'baseline_run_untrusted',
        message: `baseline run was untrusted because ${failures.map(formatFailure).join('; ')}`,
      });
    }
  }
}

/**
 * One mutation run: the single fault, then every other feature's baseline probes
 * as in-run controls against the sabotaged tree. Attribution of a red control:
 * ONLY a legitimate author-level red (`author-failed` — the control's own gate
 * assertion fired) is an attributed overlap when its feature is listed in the
 * mutation's `expectedImpact`; the run then stays trusted. Every other non-pass
 * outcome — `timeout`, `op-failed`, `engine-failed`, `inapplicable` — is an
 * infrastructure/validity failure OUTSIDE the experiment and can never be
 * attributed away: it marks the run untrusted and the mutation's verdict `broken`,
 * never counted as `caught`, even when the control's feature is in `expectedImpact`
 * (a control that failed to load, hit an unsafe sandbox op, or was inapplicable
 * proves nothing about legitimate overlap — the conservative trust model lands it
 * on `broken`). Controls are skipped when the mutation was `invalid` (the
 * experiment never ran) or already `broken`.
 *
 * Feature identity is (source template, name): a mutation's bare `expectedImpact`
 * names are its OWN source template's feature names, so the match is scoped to
 * controls from that same template. A same-named feature from a DIFFERENT template
 * is a different feature and is never attributed away — its redness conservatively
 * marks the run `broken` (same-named features must never collapse across templates).
 */
async function executeMutationRun(
  run: Extract<ProbeRunPlan, { kind: 'mutation' }>,
  ctx: MutationContext,
): Promise<void> {
  const key = probeKey(run.mutation.feature, run.mutation.probe.name);
  const result = await executeProbe(run.mutation, 'mutation', ctx);
  let verdict = mutationVerdict(result.outcome);
  let reason: ProbeVerdictReason | undefined =
    verdict === 'invalid' || verdict === 'broken' ? outcomeReason(result) : undefined;

  if ((verdict === 'caught' || verdict === 'missed') && (await needsInRunControls(run, ctx))) {
    const mutationTemplate = run.mutation.feature.template;
    const expectedImpact = new Set(run.mutation.probe.expectedImpact ?? []);
    for (const control of run.controls) {
      const controlResult = await executeProbe(control, 'control', ctx);
      if (controlResult.outcome === 'passed') {
        continue;
      }
      if (controlResult.outcome === 'inapplicable') {
        // A control that was already inapplicable in the (untouched) baseline run
        // says nothing about this mutation — it never applied. Only an
        // inapplicability the mutation INTRODUCED is a failure outside the experiment.
        // Which one it is only shows once that baseline has run, so it is settled at the end.
        ctx.baseline.undecided.push(() => {
          if (ctx.baseline.outcomes.get(probeKey(control.feature, control.probe.name)) !== 'inapplicable') {
            ctx.verdicts.set(key, 'broken');
            ctx.reasons.set(key, controlFailure(control, controlResult));
          }
        });
        continue;
      }
      // Only an author-level red gate is legitimate expected overlap. `timeout`,
      // `op-failed`, `engine-failed`, and `inapplicable` are outside-the-experiment
      // failures that must still untrust the run — they are never attributed away.
      const attributed =
        controlResult.outcome === 'author-failed' &&
        control.feature.template === mutationTemplate &&
        expectedImpact.has(control.feature.name);
      if (attributed) {
        continue; // attributed overlap: this control's own gate legitimately reddened.
      }
      verdict = 'broken';
      reason = controlFailure(control, controlResult);
      break;
    }
  }
  ctx.verdicts.set(key, verdict);
  if (reason) {
    ctx.reasons.set(key, reason);
  }
}

function controlFailure(control: PlannedProbe, result: ProbeProcessResult): ProbeVerdictReason {
  return {
    category: 'control_failed',
    message: `control ${featureLabel(control.feature)}/${control.probe.name} failed: ${result.reason ?? result.outcome}`,
  };
}

/** In-run controls always run in `full`, never in `sweep-only`, and in `hash-sweep` unless the tree is proven restored. */
async function needsInRunControls(
  run: Extract<ProbeRunPlan, { kind: 'mutation' }>,
  ctx: MutationContext,
): Promise<boolean> {
  if (ctx.controls.mode !== 'hash-sweep') {
    return ctx.controls.mode === 'full';
  }
  const guard = await evaluateHashGuard(run, ctx);
  ctx.controls.hashGuards.push(guard);
  return guard.tree !== 'clean';
}

/**
 * Execute one probe in an ISOLATED child process (see `probe-process.ts`). The
 * per-probe timeout is enforced from outside that process, so it is an absolute
 * boundary: a probe that blocks synchronously or keeps working after its deadline
 * is killed with its whole process tree and reported `timeout` — it can neither
 * hang the matrix nor mutate the sandbox after the deadline (FR10, AC6). A probe
 * with no resolved `source` cannot be isolated, so it is treated as an engine
 * failure (`broken`) rather than silently run in-process — production always
 * attaches a source (see `resolve.ts`); a missing one is a bug, never a verdict.
 */
async function executeProbe(planned: PlannedProbe, role: ProbeRole, ctx: ProbeContext): Promise<ProbeProcessResult> {
  const timeoutMs = planned.probe.timeoutMs ?? ctx.defaultTimeoutMs;
  const startedAt = Date.now();
  const result: ProbeProcessResult = planned.source
    ? await runProbeInSubprocess(
        {
          source: planned.source,
          feature: planned.feature,
          probeName: planned.probe.name,
          sandboxPath: ctx.sandbox,
          timeoutMs,
          notesPath: join(ctx.measure.notesDir, `${crypto.randomUUID()}.json`),
        },
        ctx.measure.meter,
        argv => ctx.measure.privateTmp?.wrap(ctx.sandbox, featureLabel(planned.feature), argv) ?? argv,
      )
    : { outcome: 'engine-failed', reason: 'resolved probe has no isolated runner source' };
  const { footprint } = result;
  if (footprint?.peakMemoryMb !== undefined) {
    const feature = featureLabel(planned.feature);
    const { peaks } = ctx.measure;
    peaks.set(feature, Math.max(peaks.get(feature) ?? 0, footprint.peakMemoryMb));
  }
  ctx.measure.spans.push({
    runIndex: ctx.runIndex,
    role,
    feature: featureLabel(planned.feature),
    probe: planned.probe.name,
    startedAt,
    endedAt: Date.now(),
    ...(result.notes ? { commands: result.notes.commands } : {}),
    ...(footprint ? { footprint } : {}),
  });
  return result;
}

function baselineVerdict(outcome: ProbeOutcome): ProbeVerdict {
  switch (outcome) {
    case 'passed':
      return 'proven';
    case 'inapplicable':
      return 'invalid';
    default:
      // author-failed / op-failed / timeout / engine-failed: a failing baseline is `broken`.
      return 'broken';
  }
}

function mutationVerdict(outcome: ProbeOutcome): ProbeVerdict {
  switch (outcome) {
    case 'passed':
      return 'caught';
    case 'author-failed':
      // The author's own assertion fired: the gate stayed green — the false green.
      return 'missed';
    case 'op-failed':
    case 'inapplicable':
      // The sabotage could not be applied / preconditions absent: asserts nothing.
      return 'invalid';
    case 'timeout':
    case 'engine-failed':
      // Timed out, or the engine failed to run the probe: outside the experiment.
      return 'broken';
  }
}

function allBrokenVerdicts(runs: ProbeRunPlan[]): Map<string, ProbeVerdict> {
  const verdicts = new Map<string, ProbeVerdict>();
  for (const run of runs) {
    for (const planned of plannedProbesOf(run)) {
      verdicts.set(probeKey(planned.feature, planned.probe.name), 'broken');
    }
  }
  return verdicts;
}

function setupReason(error: ProbeSetupError): ProbeVerdictReason {
  return { category: `setup_${error.phase}_failed`, message: error.message };
}

function outcomeReason(result: ProbeProcessResult, category?: string): ProbeVerdictReason {
  return {
    category: category ?? outcomeCategory(result.outcome),
    message: result.reason ?? `probe ended with ${result.outcome} without diagnostic output`,
  };
}

function outcomeCategory(outcome: ProbeOutcome): string {
  switch (outcome) {
    case 'inapplicable':
      return 'probe_inapplicable';
    case 'op-failed':
      return 'sandbox_operation_failed';
    case 'timeout':
      return 'probe_timeout';
    case 'engine-failed':
      return 'engine_failed';
    case 'author-failed':
      return 'probe_assertion_failed';
    case 'passed':
      return 'probe_passed';
  }
}

function formatFailure(failure: { planned: PlannedProbe; result: ProbeProcessResult }): string {
  return `${failure.planned.feature.template}#${failure.planned.feature.name}/${failure.planned.probe.name}: ${
    failure.result.reason ?? failure.result.outcome
  }`;
}

function plannedProbesOf(run: ProbeRunPlan): PlannedProbe[] {
  return run.kind === 'baseline' ? run.baselines : [run.mutation];
}
