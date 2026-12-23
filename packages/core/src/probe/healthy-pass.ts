import { availableParallelism } from 'node:os';
import type { ProbeVerdict, ProbeVerdictReason } from '@cyanprint/contracts';
import { CyanError, problem } from '@cyanprint/contracts';
import { markEngineRunDirRetained } from '@cyanprint/contracts/run-dir';
import { mapWithConcurrency } from '../util';
import { NOTHING_TO_SWEEP, settleEndSweep, type ProbeControlsRecord } from './controls';
import {
  allBrokenVerdicts,
  createBaselineLedger,
  DEFAULT_PROBE_TIMEOUT_MS,
  downgradeCaughtAgainstRedBaselines,
  executeBaselineRun,
  executeProbeMatrix,
  executeRun,
  featureLabel,
  lostApplicability,
  resolveSetupTimeoutMs,
  setupReason,
  type ProbeExecutionOptions,
  type ProbeExecutionSpan,
  type ProbeMatrixExecution,
  type ProbeRunRecord,
} from './executor';
import {
  buildProbeMatrix,
  mergeProbeRunConfig,
  probeKey,
  type PlannedProbe,
  type ResolvedFeatureProbes,
} from './matrix';
import { PrivateTmp } from './private-tmp';
import { prepareProbeSandboxSource, ProbeSetupError } from './sandbox';

type MatrixArgs = { repoPath: string; features: ResolvedFeatureProbes[]; options?: ProbeExecutionOptions };

/** Run the matrix the way `options.healthy` asks for (see {@link HealthyMode}). */
export async function executeMatrix(args: MatrixArgs): Promise<ProbeMatrixExecution> {
  const { healthy = 'one-by-one', controls, parallelism = availableParallelism() } = args.options ?? {};
  if (healthy === 'one-by-one') {
    return await executeProbeMatrix(args);
  }
  if (controls !== 'sweep-only') {
    throw new CyanError(
      problem('validation', 'probe_healthy_needs_sweep_only', `Healthy mode "${healthy}" needs controls "sweep-only".`),
    );
  }
  const because =
    parallelism <= 1
      ? 'only one probe may run at a time'
      : mergeProbeRunConfig(args.features).setup.post?.length
        ? 'setup.post may leave something else in every sandbox'
        : undefined;
  if (because !== undefined) {
    const execution = await executeProbeMatrix(args);
    execution.controls.healthy = { mode: 'one-by-one', because };
    return execution;
  }
  return await executeSplitMatrix(args, healthy, parallelism);
}

/** The healthy probes of one run, judged by the reference engine's own rules. */
type HealthyRun = {
  verdicts: Map<string, ProbeVerdict>;
  reasons: Map<string, ProbeVerdictReason>;
  redFeatures: Map<string, ProbeVerdictReason>;
};

/**
 * `safe` and `fast`: every feature's healthy probes in a sandbox of their own, next to the
 * mutations, and all healthy probes again after the last mutation. Whatever was not
 * green in ANY of these runs is not green in the report.
 */
async function executeSplitMatrix(
  args: MatrixArgs,
  mode: 'safe' | 'fast',
  parallelism: number,
): Promise<ProbeMatrixExecution> {
  const options = args.options ?? {};
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const matrix = buildProbeMatrix(args.features);
  const controls: ProbeControlsRecord = { mode: 'sweep-only', ledger: 'trusted', hashGuards: [], healthy: { mode } };
  const verdicts = new Map<string, ProbeVerdict>();
  const reasons = new Map<string, ProbeVerdictReason>();
  const spans: ProbeExecutionSpan[] = [];
  const runs: ProbeRunRecord[] = [];

  const config = mergeProbeRunConfig(args.features);
  let source;
  try {
    source = await prepareProbeSandboxSource({
      repoPath: args.repoPath,
      ...config,
      sandboxRoot: options.sandboxRoot,
      commandTimeoutMs: resolveSetupTimeoutMs(options, defaultTimeoutMs),
    });
  } catch (error) {
    if (!(error instanceof ProbeSetupError)) {
      throw error;
    }
    const broken = allBrokenVerdicts(matrix);
    settleEndSweep(controls, {
      runIndex: matrix.length,
      ran: false,
      skipped: `setup.pre failed: ${error.message}`,
      failures: [],
    });
    return {
      verdicts: broken,
      reasons: new Map([...broken.keys()].map(key => [key, setupReason(error)])),
      runs,
      spans,
      controls,
    };
  }

  /** Healthy probes one after the other in one fresh sandbox. */
  const runHealthy = async (
    baselines: PlannedProbe[],
    kind: 'baseline' | 'sweep',
    runIndex: number,
    wrap: ((argv: string[]) => string[]) | undefined,
  ): Promise<HealthyRun> => {
    const startedAt = Date.now();
    const run: HealthyRun = { verdicts: new Map(), reasons: new Map(), redFeatures: new Map() };
    const own: ProbeExecutionSpan[] = [];
    const sandbox = await source.createRun();
    try {
      await executeBaselineRun(
        { kind: 'baseline', baselines },
        {
          ...run,
          runIndex,
          sandbox: sandbox.path,
          defaultTimeoutMs,
          spans: own,
          baseline: { ...createBaselineLedger(), redFeatures: run.redFeatures },
          wrap,
        },
      );
    } finally {
      if (!options.keepSandboxes) {
        await sandbox.dispose();
      }
    }
    spans.push(...own.map(span => ({ ...span, role: kind })));
    const labels = new Set(baselines.map(({ feature }) => featureLabel(feature)));
    runs.push({
      runIndex,
      kind,
      ...(labels.size === 1 ? { feature: [...labels][0] } : {}),
      ...(options.keepSandboxes ? { sandboxPath: sandbox.path } : {}),
      startedAt,
      endedAt: Date.now(),
    });
    return run;
  };

  try {
    const healthy = matrix.flatMap(run => (run.kind === 'baseline' ? run.baselines : []));
    const groups = args.features
      .map(({ feature, definition }) => ({
        alone: definition.runsAlone === true,
        probes: healthy.filter(planned => planned.feature === feature),
      }))
      .filter(({ probes }) => probes.length > 0);
    const lonely = new Set(
      args.features.flatMap(each => (each.definition.runsAlone ? [featureLabel(each.feature)] : [])),
    );
    const mutations = matrix.filter(run => run.kind === 'mutation');
    const tmp = await PrivateTmp.open(source.root, groups.length);
    if ('unavailable' in tmp) {
      controls.healthy = { mode, sharedTmp: tmp.unavailable };
    }
    const privateTmp = 'unavailable' in tmp ? undefined : tmp;

    const seen: HealthyRun[] = [];
    await runAll(parallelism, [
      ...groups.map(({ alone, probes }, index) => ({
        alone,
        run: async () => {
          seen[index] = await runHealthy(probes, 'baseline', index, privateTmp?.view(`healthy-${index}`));
        },
      })),
      ...mutations.map((run, index) => ({
        alone: lonely.has(featureLabel(run.mutation.feature)),
        run: async () => {
          const startedAt = Date.now();
          const runIndex = groups.length + index;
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
            baseline: createBaselineLedger(),
          });
          runs.push({ ...record, runIndex, kind: 'mutation', startedAt, endedAt: Date.now() });
        },
      })),
    ]);

    // Every run above is over. What they left in their own `/tmp` is there for the sweep.
    const sweepIndex = groups.length + mutations.length;
    const left = groups.map((_, index) => `healthy-${index}`);
    const parts = mode === 'safe' ? [{ alone: true, probes: healthy }] : groups;
    const swept: HealthyRun[] = [];
    let skipped = healthy.length === 0 ? NOTHING_TO_SWEEP : undefined;
    if (skipped === undefined) {
      try {
        await runAll(
          parallelism,
          parts.map((part, index) => ({
            alone: part.alone,
            run: async () => {
              const wrap = privateTmp?.view(`sweep-${index}`, left);
              swept[index] = await runHealthy(part.probes, 'sweep', sweepIndex + index, wrap);
            },
          })),
        );
      } catch (error) {
        skipped = error instanceof Error ? error.message : String(error);
      }
    }
    // Without the holes a sweep that could not start leaves.
    const finished = swept.filter(Boolean);
    settleEndSweep(controls, {
      runIndex: sweepIndex,
      ran: skipped === undefined,
      ...(skipped === undefined ? {} : { skipped }),
      failures: healthy.flatMap(({ feature, probe }) => {
        const key = probeKey(feature, probe.name);
        const neverApplied = seen.some(run => run.verdicts.get(key) === 'invalid');
        return finished.flatMap(run => {
          const reason = run.reasons.get(key);
          const lost = run.verdicts.get(key) === 'invalid' && !neverApplied;
          if (reason?.category !== 'baseline_failed' && !lost) {
            return [];
          }
          const message = lost ? lostApplicability(reason?.message) : (reason?.message ?? '');
          return [{ feature: featureLabel(feature), probe: probe.name, reason: message }];
        });
      }),
    });

    const redFeatures = unite(healthy, [...seen, ...finished], verdicts, reasons);
    downgradeCaughtAgainstRedBaselines(matrix, { ...createBaselineLedger(), redFeatures }, verdicts, reasons);
  } finally {
    if (options.keepSandboxes) {
      await markEngineRunDirRetained(source.root);
    } else {
      await source.dispose();
    }
  }
  runs.sort((first, second) => first.runIndex - second.runIndex);
  const snapshotPath = options.keepSandboxes ? source.snapshotPath : undefined;
  return { verdicts, reasons, runs, spans, snapshotPath, controls };
}

/** The worst verdict of every healthy probe over all its runs. One red anywhere untrusts all of them, as in one run. */
function unite(
  healthy: PlannedProbe[],
  runs: HealthyRun[],
  verdicts: Map<string, ProbeVerdict>,
  reasons: Map<string, ProbeVerdictReason>,
): Map<string, ProbeVerdictReason> {
  const redFeatures = new Map(runs.flatMap(run => [...run.redFeatures]));
  const red = [...redFeatures].map(([feature, { message }]) => `${feature}: ${message}`).join('; ');
  for (const { feature, probe } of healthy) {
    const key = probeKey(feature, probe.name);
    const found = runs.flatMap(run => {
      const verdict = run.verdicts.get(key);
      return verdict ? [{ verdict, reason: run.reasons.get(key) }] : [];
    });
    const worst =
      found.find(({ reason }) => reason?.category === 'baseline_failed') ??
      found.find(({ verdict }) => verdict === 'invalid') ??
      (red === ''
        ? found[0]
        : {
            verdict: 'broken' as const,
            reason: { category: 'baseline_run_untrusted', message: `a healthy run was untrusted because ${red}` },
          });
    verdicts.set(key, worst?.verdict ?? 'broken');
    if (worst?.reason) {
      reasons.set(key, worst.reason);
    }
  }
  return redFeatures;
}

/** Up to `parallelism` tasks at once, then one by one those that need the machine to themselves. */
async function runAll(parallelism: number, tasks: Array<{ alone: boolean; run(): Promise<void> }>): Promise<void> {
  // Every task settles before the first error is thrown: the caller deletes their sandboxes.
  const errors: unknown[] = [];
  const settle = async (task: { run(): Promise<void> }): Promise<void> => {
    try {
      await task.run();
    } catch (error) {
      errors.push(error);
    }
  };
  await mapWithConcurrency(
    tasks.filter(task => !task.alone),
    parallelism,
    settle,
  );
  await mapWithConcurrency(
    tasks.filter(task => task.alone),
    1,
    settle,
  );
  if (errors.length > 0) {
    throw errors[0];
  }
}
