import { availableParallelism } from 'node:os';
import type { ProbeVerdict, ProbeVerdictReason } from '@cyanprint/contracts';
import { markEngineRunDirRetained } from '@cyanprint/contracts/run-dir';
import { mapWithConcurrency } from '../util';
import type { Footprint } from './footprint';
import { ProbeSetupError, prepareProbeSandboxSource } from './sandbox';
import { runProbeInSubprocess, type ProbeOutcome, type ProbeProcessResult } from './probe-process';
import {
  buildProbeMatrix,
  mergeProbeRunConfig,
  probeKey,
  type PlannedProbe,
  type ProbeRunPlan,
  type ResolvedFeatureProbes,
} from './matrix';
import {
  NOTHING_TO_SWEEP,
  settleEndSweep,
  type HealthyMode,
  type ProbeControlsMode,
  type ProbeControlsRecord,
  type ProbeEndSweep,
  type ProbeHashGuard,
  type ProbeSweepFailure,
} from './controls';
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

export type ProbeExecutionOptions = {
  /**
   * Concurrent runs. Default = min(number of runs, os.availableParallelism()) —
   * the machine maximum, never all-runs-at-once on matrices larger than the core
   * count, which also bounds peak sandbox disk to ≈ parallelism × repo size.
   * An explicit value overrides in either direction.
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
  /** How mutations are validated (default `full`); see {@link ProbeControlsMode}. */
  controls?: ProbeControlsMode;
  /** How the healthy probes run (default `one-by-one`); see {@link HealthyMode}. Read by `executeMatrix`. */
  healthy?: HealthyMode;
};

export type ProbeRole = 'baseline' | 'mutation' | 'control' | 'sweep';

/** A probe execution interval, for overlap/serialization assertions (AC11). */
export type ProbeExecutionSpan = {
  runIndex: number;
  role: ProbeRole;
  feature: string;
  probe: string;
  startedAt: number;
  endedAt: number;
  /** Commands the probe gave `repo.exec`; absent when it was killed. */
  commands?: string[];
  footprint?: Footprint;
};

export type ProbeRunRecord = {
  runIndex: number;
  kind: 'baseline' | 'mutation' | 'sweep';
  /** The one feature whose healthy probes ran; absent when all of them did. */
  feature?: string;
  mutation?: { feature: string; probe: string };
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
  const options = args.options ?? {};
  const runs = buildProbeMatrix(args.features);
  const config = mergeProbeRunConfig(args.features);
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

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
      };
    }
    throw error;
  }

  const verdicts = new Map<string, ProbeVerdict>();
  const reasons = new Map<string, ProbeVerdictReason>();
  const spans: ProbeExecutionSpan[] = [];
  const runRecords: ProbeRunRecord[] = [];
  // `mapWithConcurrency` is `Promise.all`-backed: a rejecting worker settles the whole
  // call immediately while sibling workers keep running in the background. Rethrowing
  // straight out of the mapped callback would race the `finally` below — `source.dispose()`
  // (which deletes the sandbox root) could run while other `executeRun`s are still using
  // sandboxes under it. Instead, swallow per-run errors into `firstError` so every worker
  // runs to completion (every run settles) before dispose, then surface the first error.
  let firstError: unknown;
  let failed = false;
  const baseline = createBaselineLedger();
  try {
    const parallelism = options.parallelism ?? Math.min(runs.length, availableParallelism());
    await mapWithConcurrency(runs, parallelism, async (run, runIndex) => {
      const startedAt = Date.now();
      try {
        const record = await executeRun({
          source,
          run,
          runIndex,
          defaultTimeoutMs,
          verdicts,
          reasons,
          spans,
          options,
          controls,
          baseline,
        });
        runRecords.push({ ...record, runIndex, kind: run.kind, startedAt, endedAt: Date.now() });
      } catch (error) {
        // `failed`, not `firstError`'s truthiness: a falsy throw (`throw 0`, `throw undefined`)
        // is still a failure and must not be swallowed.
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    });
    if (controls.mode !== 'full' && !failed) {
      settleEndSweep(
        controls,
        await executeEndSweep({ source, runs, defaultTimeoutMs, spans, options, runRecords, baseline }),
      );
    }
  } finally {
    if (options.keepSandboxes) {
      // Retained sandboxes are evidence for a human to read after this process is gone,
      // so mark them: the run-dir reaper treats an unmarked root whose owner has exited
      // as abandoned state and would otherwise delete exactly what NFC3 kept.
      await markEngineRunDirRetained(source.root);
    } else {
      await source.dispose();
    }
  }
  if (failed) {
    throw firstError;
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
  };
}

type SandboxSource = Awaited<ReturnType<typeof prepareProbeSandboxSource>>;

/** Every baseline probe once more, in one fresh sandbox, after the whole matrix finished. */
async function executeEndSweep(args: {
  source: SandboxSource;
  runs: ProbeRunPlan[];
  defaultTimeoutMs: number;
  spans: ProbeExecutionSpan[];
  options: ProbeExecutionOptions;
  runRecords: ProbeRunRecord[];
  baseline: BaselineLedger;
}): Promise<ProbeEndSweep> {
  // Without a first outcome (its `setup.post` failed) nothing is known, so nothing was lost.
  const appliedBefore = ({ feature, probe }: PlannedProbe): boolean => {
    const { outcomes } = args.baseline;
    const key = probeKey(feature, probe.name);
    return outcomes.has(key) && outcomes.get(key) !== 'inapplicable';
  };
  const runIndex = args.runs.length;
  const baselines = args.runs.flatMap(run => (run.kind === 'baseline' ? run.baselines : []));
  if (baselines.length === 0 || !args.runs.some(run => run.kind === 'mutation')) {
    return { runIndex, ran: false, skipped: NOTHING_TO_SWEEP, failures: [] };
  }
  const startedAt = Date.now();
  let sandbox;
  try {
    sandbox = await args.source.createRun();
  } catch (error) {
    return { runIndex, ran: false, skipped: error instanceof Error ? error.message : String(error), failures: [] };
  }
  const failures: ProbeSweepFailure[] = [];
  try {
    for (const planned of baselines) {
      const result = await executeProbe(planned, 'sweep', { ...args, runIndex, sandbox: sandbox.path });
      if (baselineVerdict(result.outcome) === 'broken') {
        failures.push({
          feature: featureLabel(planned.feature),
          probe: planned.probe.name,
          reason: result.reason ?? result.outcome,
        });
      } else if (result.outcome === 'inapplicable' && appliedBefore(planned)) {
        failures.push({
          feature: featureLabel(planned.feature),
          probe: planned.probe.name,
          reason: lostApplicability(result.reason),
        });
      }
    }
  } finally {
    if (!args.options.keepSandboxes) {
      await sandbox.dispose();
    }
  }
  args.runRecords.push({
    runIndex,
    kind: 'sweep',
    ...(args.options.keepSandboxes ? { sandboxPath: sandbox.path } : {}),
    startedAt,
    endedAt: Date.now(),
  });
  return { runIndex, ran: true, failures };
}

/** A healthy probe that applied before the mutations and no longer does proves nothing: a fault, like a red one. */
export const lostApplicability = (reason: string | undefined) => `no longer applies: ${reason ?? 'no reason given'}`;

export async function executeRun(args: {
  source: SandboxSource;
  run: ProbeRunPlan;
  runIndex: number;
  defaultTimeoutMs: number;
  verdicts: Map<string, ProbeVerdict>;
  reasons: Map<string, ProbeVerdictReason>;
  spans: ProbeExecutionSpan[];
  options: ProbeExecutionOptions;
  controls: ProbeControlsRecord;
  baseline: BaselineLedger;
}): Promise<{ mutation?: { feature: string; probe: string }; sandboxPath?: string }> {
  const { run, runIndex, defaultTimeoutMs, verdicts, spans, baseline } = args;
  const mutationLabel =
    run.kind === 'mutation'
      ? { feature: `${run.mutation.feature.template}#${run.mutation.feature.name}`, probe: run.mutation.probe.name }
      : undefined;

  let sandbox;
  try {
    sandbox = await args.source.createRun();
  } catch (error) {
    if (run.kind === 'baseline') {
      baseline.settle();
    }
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
        spans,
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
        spans,
        baseline,
        controls: args.controls,
        integrity,
      });
    }
  } finally {
    if (run.kind === 'baseline') {
      baseline.settle();
    }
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
  spans: ProbeExecutionSpan[];
  /** Puts something in front of a probe's process that replaces itself with it. */
  wrap?: (argv: string[]) => string[];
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

/**
 * What the baseline run observed, shared with the (concurrent) mutation runs. The
 * baseline run is always run 0, so it is already executing before any mutation run
 * can ask; `settled` resolves when it ends for ANY reason (so nothing waits forever).
 */
type BaselineLedger = {
  /** Raw outcome of each baseline probe, keyed by `probeKey`. */
  outcomes: Map<string, ProbeOutcome>;
  /** Features (`template#name`) with at least one baseline that failed on its own. */
  redFeatures: Map<string, ProbeVerdictReason>;
  settled: Promise<void>;
  settle: () => void;
};

export function createBaselineLedger(): BaselineLedger {
  let settle!: () => void;
  const settled = new Promise<void>(resolve => {
    settle = resolve;
  });
  return { outcomes: new Map(), redFeatures: new Map(), settled, settle };
}

export function featureLabel(feature: { template: string; name: string }): string {
  return `${feature.template}#${feature.name}`;
}

/**
 * A mutation that went red proves nothing when the SAME feature's own baseline was
 * already red: the gate was failing before the sabotage, so `caught` is a false
 * proof. Land those on `broken` (`baseline_failed`) — a red baseline is a failure
 * outside the experiment.
 */
export function downgradeCaughtAgainstRedBaselines(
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
export async function executeBaselineRun(
  run: Extract<ProbeRunPlan, { kind: 'baseline' }>,
  ctx: RunContext,
): Promise<void> {
  const outcomes = new Map<string, { planned: PlannedProbe; result: ProbeProcessResult }>();
  const failures: Array<{ planned: PlannedProbe; result: ProbeProcessResult }> = [];
  for (const planned of run.baselines) {
    const result = await executeProbe(planned, 'baseline', ctx);
    outcomes.set(probeKey(planned.feature, planned.probe.name), { planned, result });
    ctx.baseline.outcomes.set(probeKey(planned.feature, planned.probe.name), result.outcome);
    if (
      result.outcome === 'author-failed' ||
      result.outcome === 'op-failed' ||
      result.outcome === 'timeout' ||
      result.outcome === 'engine-failed'
    ) {
      failures.push({ planned, result });
      const label = featureLabel(planned.feature);
      if (!ctx.baseline.redFeatures.has(label)) {
        ctx.baseline.redFeatures.set(label, outcomeReason(result, 'baseline_failed'));
      }
    }
  }
  for (const [key, { result }] of outcomes) {
    const verdict = baselineVerdict(result.outcome);
    const finalVerdict = failures.length > 0 && verdict === 'proven' ? 'broken' : verdict;
    ctx.verdicts.set(key, finalVerdict);
    if (finalVerdict === 'invalid') {
      ctx.reasons.set(key, outcomeReason(result));
    } else if (verdict === 'broken') {
      ctx.reasons.set(key, outcomeReason(result, 'baseline_failed'));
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
        await ctx.baseline.settled;
        if (ctx.baseline.outcomes.get(probeKey(control.feature, control.probe.name)) === 'inapplicable') {
          continue;
        }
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
      reason = {
        category: 'control_failed',
        message: `control ${control.feature.template}#${control.feature.name}/${control.probe.name} failed: ${
          controlResult.reason ?? controlResult.outcome
        }`,
      };
      break;
    }
  }
  ctx.verdicts.set(key, verdict);
  if (reason) {
    ctx.reasons.set(key, reason);
  }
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
    ? await runProbeInSubprocess({
        source: planned.source,
        feature: planned.feature,
        probeName: planned.probe.name,
        sandboxPath: ctx.sandbox,
        timeoutMs,
        wrap: ctx.wrap,
      })
    : { outcome: 'engine-failed', reason: 'resolved probe has no isolated runner source' };
  ctx.spans.push({
    runIndex: ctx.runIndex,
    role,
    feature: `${planned.feature.template}#${planned.feature.name}`,
    probe: planned.probe.name,
    startedAt,
    endedAt: Date.now(),
    ...(result.commands ? { commands: result.commands } : {}),
    ...(result.footprint ? { footprint: result.footprint } : {}),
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

export function allBrokenVerdicts(runs: ProbeRunPlan[]): Map<string, ProbeVerdict> {
  const verdicts = new Map<string, ProbeVerdict>();
  for (const run of runs) {
    for (const planned of plannedProbesOf(run)) {
      verdicts.set(probeKey(planned.feature, planned.probe.name), 'broken');
    }
  }
  return verdicts;
}

export function setupReason(error: ProbeSetupError): ProbeVerdictReason {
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
