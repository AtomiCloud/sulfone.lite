import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ProbeFeatureIdentity, ProbeRunReport } from '@cyanprint/contracts';
import { CyanError, PROBE_CONTRACT_VERSION, problem } from '@cyanprint/contracts';
import {
  checkProbeManifestDrift,
  declaredFeatureSetForRepo,
  exists,
  loadManifest,
  PROBE_CONTROLS_MODES,
  PROBE_MANIFEST_FILE,
  runProbeMatrix,
  summarizeProbeReport,
  writeProbeManifest,
  type ProbeControlsMode,
  type ProbeControlsRecord,
  type ProbeExecutionOptions,
  type ProbeSelectionInput,
  type ProbeSourcesInput,
} from '@cyanprint/core';
import { parseFlags, flagBool, flagString, parseParallel } from '../args';
import { failure, kv, printJson, printSection, success } from '../ui';
import { VERSION } from '../version';

/**
 * `cyanprint probe` (FR12/FR13): prove feature promises against an ALREADY
 * materialized repo through the same `runProbeMatrix` engine as the test-flow
 * probe tier — there is no second execution path. Two pinned invocation modes:
 *
 * - explicit-source — `cyanprint probe <repo> --probes <dir> --features <file>`:
 *   the probe-author debug path; the manifest gate is SKIPPED (the run asserts
 *   nothing about any template's declared promises).
 * - declaration — `cyanprint probe <repo> --template <dir>`: the feature set is
 *   the repo's persisted `.cyan_state.yaml` union scoped to THIS `--template`'s
 *   own install contribution (see `declaredFeatureSetForRepo` in core) — so a
 *   multi-install repo's sibling features are proven only by their own
 *   `--template` runs, never leaked in here, while a template whose declarations
 *   drifted away from the repo's recorded promises fails loudly
 *   (`probe_declared_feature_drift`) instead of running a silently smaller
 *   matrix; the manifest drift gate fires (FR6) unless `--update-manifest` just
 *   regenerated it.
 */
export async function probeCommand(argv: string[]): Promise<void> {
  const { positional, flags } = parseFlags(argv);
  const json = flagBool(flags, 'json');
  const repo = positional[0];
  const templateFlag = flagString(flags, 'template');
  const probesFlag = flagString(flags, 'probes');
  const featuresFlag = flagString(flags, 'features');
  const updateManifest = flagBool(flags, 'update-manifest');

  if (updateManifest) {
    if (!templateFlag) {
      throw new Error('--update-manifest requires --template <dir>: the committed probes.yaml lives in the template');
    }
    if (probesFlag || featuresFlag) {
      throw new Error(
        "--update-manifest regenerates a template's committed probes.yaml from its own declarations — " +
          'it cannot be combined with an explicit probe source (--probes/--features)',
      );
    }
    const templateDir = resolve(templateFlag);
    const manifest = await writeProbeManifest(templateDir);
    const manifestPath = join(templateDir, PROBE_MANIFEST_FILE);
    const probeCount = manifest.features.reduce((count, feature) => count + feature.probes.length, 0);
    if (json) {
      // Under --json, stdout must stay valid machine-readable JSON. When combined
      // with a run, the human manifest-update summary would corrupt the JSON run
      // payload printed below, so suppress it — the manifest was still regenerated
      // and the drift gate is satisfied. Standalone (no repo), the update is the
      // whole output, so emit it as JSON.
      if (!repo) {
        printJson({ status: 'updated', path: manifestPath, features: manifest.features.length, probes: probeCount });
      }
    } else {
      console.log(success(`wrote ${manifestPath}`));
      printSection('Manifest', [kv('features', manifest.features.length), kv('probes', probeCount)]);
    }
    if (!repo) {
      return;
    }
  }

  if (!repo) {
    throw new Error('probe requires a materialized repo path (or --update-manifest with --template)');
  }
  const repoPath = resolve(repo);
  if (!(await exists(repoPath))) {
    throw new Error(`materialized repo not found: ${repo}`);
  }

  if (templateFlag && (probesFlag || featuresFlag)) {
    throw new Error(
      'choose one probe source mode: --template <dir> (declarations) or --probes <dir> --features <file> (explicit source)',
    );
  }
  if (Boolean(probesFlag) !== Boolean(featuresFlag)) {
    throw new Error('explicit-source mode needs BOTH --probes <dir> and --features <file>');
  }

  const controlsMode = parseControlsMode(flagString(flags, 'controls'));
  let probeSources: ProbeSourcesInput;
  let features: ProbeFeatureIdentity[];
  if (probesFlag && featuresFlag) {
    const sourceDir = await normalizeProbeSource(probesFlag);
    probeSources = { mode: 'explicit-source', dir: sourceDir };
    features = await readFeatureSet(featuresFlag, sourceDir);
  } else if (templateFlag) {
    const templateDir = resolve(templateFlag);
    features = await declaredFeatureSetForRepo(repoPath, templateDir);
    if (features.length > 0 && !updateManifest) {
      // FR6, both entry points, one rule: probing a feature-declaring template via
      // its own declarations requires a committed, drift-free probes.yaml.
      await checkManifestGate(templateDir);
    }
    probeSources = { mode: 'declaration', templateDir };
  } else {
    throw new Error('probe needs a probe source: --template <dir>, or --probes <dir> with --features <file>');
  }

  if (features.length === 0) {
    // A valid no-op run (no composed template declares features) still honours
    // BOTH output surfaces: --report must produce the run report file at parity
    // with --json — automation may request the artifact regardless of whether
    // anything was probed. Build the empty payload once and route it through the
    // same write/emit path as a real matrix run.
    const emptyPayload = {
      mode: 'matrix' as const,
      repo: repoPath,
      source:
        probeSources.mode === 'declaration'
          ? { mode: probeSources.mode, template: probeSources.templateDir }
          : { mode: probeSources.mode, dir: probeSources.dir },
      counts: emptyCounts(),
      controls: { mode: controlsMode, ledger: 'trusted' as const },
      report: emptyReport(),
      note: 'no declared features to probe',
    };
    const reportPath = flagString(flags, 'report');
    if (reportPath) {
      await writeFile(reportPath, JSON.stringify(emptyPayload, null, 2), 'utf8');
    }
    if (json) {
      printJson(emptyPayload);
    } else {
      console.log(success(`nothing to probe: no composed template declares features for ${repo}`));
    }
    return;
  }

  // Read before the run: a typo must not cost a whole matrix, and --report may overwrite the file.
  const compareFlag = flagString(flags, 'compare');
  const earlier = compareFlag ? await readEarlierRun(compareFlag) : undefined;
  const selection = buildSelection(flagString(flags, 'feature'), flagString(flags, 'probe'));
  const options: ProbeExecutionOptions = {
    parallelism: parseParallel(flagString(flags, 'parallel')),
    maxMemoryMb: parseMaxMemory(flagString(flags, 'max-memory')),
    timeoutMs: parseTimeoutSeconds(flagString(flags, 'timeout')),
    keepSandboxes: flagBool(flags, 'keep-sandbox'),
    controls: controlsMode,
  };

  const result = await runProbeMatrix({ repoPath, probeSources, features, selection, options });
  const summary = summarizeProbeReport(result.report);
  const counts = {
    proven: summary.proven,
    caught: summary.caught,
    missed: summary.missed,
    invalid: summary.invalid,
    broken: summary.broken,
  };
  // Selection is a debug mode: the report is labelled so nobody reads a
  // selected subset as full-matrix results (FR13).
  const mode: 'matrix' | 'selection' = selection ? 'selection' : 'matrix';
  const sandboxes = result.runs
    .filter(run => run.sandboxPath)
    .map(run => ({
      runIndex: run.runIndex,
      kind: run.kind,
      ...(run.mutation ? { mutation: run.mutation } : {}),
      ...(run.feature ? { feature: run.feature } : {}),
      sandboxPath: run.sandboxPath as string,
    }));
  const differences = earlier && compareRuns(earlier, { report: result.report, controls: result.controls });
  const payload = {
    mode,
    repo: repoPath,
    source:
      probeSources.mode === 'declaration'
        ? { mode: probeSources.mode, template: probeSources.templateDir }
        : { mode: probeSources.mode, dir: probeSources.dir },
    counts,
    controls: controlsPayload(result.controls),
    report: result.report,
    details: { engine: VERSION, ...result.details },
    ...(differences ? { comparison: { with: compareFlag, differences } } : {}),
    ...(options.keepSandboxes ? { snapshotPath: result.snapshotPath, sandboxes } : {}),
  };

  const reportPath = flagString(flags, 'report');
  if (reportPath) {
    await writeFile(reportPath, JSON.stringify(payload, null, 2), 'utf8');
  }
  const failed =
    counts.missed > 0 ||
    counts.broken > 0 ||
    result.controls.ledger === 'untrusted' ||
    (differences !== undefined && differences.length > 0);
  if (differences && differences.length > 0) {
    // On stderr too, so that it is seen next to `--json`.
    console.error(failure(`the verdicts differ from ${compareFlag} in ${differences.length} place(s)`));
    for (const { subject, before, now } of differences) {
      console.error(`  ${subject}: ${before} there, ${now} here`);
    }
  }
  if (json) {
    printJson(payload);
  } else {
    console.log(failed ? failure(`probe ${repo}`) : success(`probe ${repo}`));
    if (mode === 'selection') {
      console.log('selection run — a debug subset, not full-matrix results');
    }
    if (result.controls.mode !== 'full') {
      printSection('Controls', controlsRows(result.controls));
    }
    if (result.details.sharedTmp !== undefined && result.details.parallelism > 1) {
      printSection('Isolation', [kv('/tmp', `shared by probes running side by side — ${result.details.sharedTmp}`)]);
    }
    printSection('Verdicts', verdictRows(result.report));
    printSection('Summary', [
      kv('proven', counts.proven),
      kv('caught', counts.caught),
      kv('missed', counts.missed),
      kv('invalid', counts.invalid),
      kv('broken', counts.broken),
    ]);
    if (options.keepSandboxes) {
      printSection('Sandboxes (kept)', [
        kv('snapshot', result.snapshotPath),
        ...sandboxes.map(sandbox =>
          kv(
            sandbox.mutation
              ? `run ${sandbox.runIndex} (${sandbox.mutation.feature}/${sandbox.mutation.probe})`
              : `run ${sandbox.runIndex} (${sandbox.kind}${sandbox.feature ? ` ${sandbox.feature}` : ''})`,
            sandbox.sandboxPath,
          ),
        ),
      ]);
    }
  }
  if (failed) {
    process.exitCode = 1;
  }
}

/** The part of a `--report` file that says what was proven. */
type EarlierRun = { report: ProbeRunReport; controls: { ledger: string } };

async function readEarlierRun(file: string): Promise<EarlierRun> {
  const parsed = JSON.parse(await readFile(resolve(file), 'utf8')) as Partial<EarlierRun> | null;
  if (!Array.isArray(parsed?.report?.features) || typeof parsed.controls?.ledger !== 'string') {
    throw new Error(`--compare needs a file written by --report: ${file}`);
  }
  return parsed as EarlierRun;
}

/** Every probe whose verdict is not the same in both runs, a probe only one of them has included. */
function compareRuns(
  earlier: EarlierRun,
  current: EarlierRun,
): Array<{ subject: string; before: string; now: string }> {
  const outcomes = ({ report, controls }: EarlierRun): Map<string, string> =>
    new Map([
      ['ledger', controls.ledger],
      ...report.features.flatMap(feature =>
        feature.probes.map(
          probe => [`${feature.template}#${feature.name}/${probe.name}`, probe.verdict as string] as const,
        ),
      ),
    ]);
  const [before, now] = [outcomes(earlier), outcomes(current)];
  return [...new Set([...before.keys(), ...now.keys()])]
    .filter(subject => before.get(subject) !== now.get(subject))
    .map(subject => ({
      subject,
      before: before.get(subject) ?? 'not run',
      now: now.get(subject) ?? 'not run',
    }));
}

/** Re-throw drift failures with the author-facing regenerate hint attached. */
async function checkManifestGate(templateDir: string): Promise<void> {
  try {
    await checkProbeManifestDrift(templateDir);
  } catch (error) {
    if (error instanceof CyanError && error.problem.code === 'probe_manifest_drift') {
      throw new CyanError(
        problem(
          error.problem.category,
          error.problem.code,
          `${error.problem.message}\nRegenerate with: cyanprint probe --template ${templateDir} --update-manifest`,
          error.problem.details,
        ),
      );
    }
    throw error;
  }
}

/** Accept a template dir containing `probes/`, or the `probes/` folder itself. */
async function normalizeProbeSource(dir: string): Promise<string> {
  const absolute = resolve(dir);
  if (await exists(join(absolute, 'probes'))) {
    return absolute;
  }
  if (basename(absolute) === 'probes' && (await exists(absolute))) {
    return dirname(absolute);
  }
  throw new Error(`--probes must name a template dir containing probes/, or a probes folder itself: ${dir}`);
}

/**
 * Parse the `--features` JSON file: an array of `{template, name}` identities,
 * with bare-string names allowed when the probe source is a template dir whose
 * manifest supplies the owning `owner/name` ref.
 */
async function readFeatureSet(file: string, sourceDir: string): Promise<ProbeFeatureIdentity[]> {
  const parsed = JSON.parse(await readFile(isAbsolute(file) ? file : resolve(file), 'utf8')) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`--features file must contain a non-empty JSON array: ${file}`);
  }
  let sourceRef: string | undefined;
  const defaultTemplate = async (): Promise<string> => {
    if (!sourceRef) {
      try {
        const { manifest } = await loadManifest(sourceDir);
        sourceRef = `${manifest.owner}/${manifest.name}`;
      } catch {
        throw new Error(
          `--features entries given as bare names need a template-dir probe source to supply the owning template; ` +
            `use the {"template":"owner/name","name":"feature"} form instead (${file})`,
        );
      }
    }
    return sourceRef;
  };
  const features: ProbeFeatureIdentity[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string' && entry.length > 0) {
      features.push({ template: await defaultTemplate(), name: entry });
      continue;
    }
    if (
      entry &&
      typeof entry === 'object' &&
      typeof (entry as { template?: unknown }).template === 'string' &&
      typeof (entry as { name?: unknown }).name === 'string'
    ) {
      const identity = entry as { template: string; name: string };
      features.push({ template: identity.template, name: identity.name });
      continue;
    }
    throw new Error(`--features entries must be feature names or {"template","name"} objects: ${file}`);
  }
  return features;
}

function buildSelection(
  featureList: string | undefined,
  probeList: string | undefined,
): ProbeSelectionInput | undefined {
  const features = splitList(featureList);
  const probes = splitList(probeList);
  if (features.length === 0 && probes.length === 0) {
    return undefined;
  }
  return {
    ...(features.length > 0 ? { features } : {}),
    ...(probes.length > 0 ? { probes } : {}),
  };
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0);
}

function verdictRows(report: ProbeRunReport): string[] {
  const rows: string[] = [];
  for (const feature of report.features) {
    rows.push(`${feature.template}#${feature.name}`);
    for (const probe of feature.probes) {
      rows.push(`  ${kv(probe.verdict, `${probe.name} — ${probe.description}`)}`);
      if (probe.reason) {
        rows.push(`    reason [${probe.reason.category}]: ${probe.reason.message}`);
      }
    }
  }
  return rows;
}

function emptyCounts(): Record<'proven' | 'caught' | 'missed' | 'invalid' | 'broken', number> {
  return { proven: 0, caught: 0, missed: 0, invalid: 0, broken: 0 };
}

function emptyReport(): ProbeRunReport {
  // Reuse the single source of truth for the contract version (as the normal report
  // builder in packages/core/src/probe/manifest.ts does) so the no-feature path can
  // never drift from the canonical value.
  return { contractVersion: PROBE_CONTRACT_VERSION, features: [] };
}

function parseControlsMode(value: string | undefined): ProbeControlsMode {
  if (value === undefined) {
    return 'full';
  }
  const mode = PROBE_CONTROLS_MODES.find(candidate => candidate === value);
  if (!mode) {
    throw new Error(`--controls must be one of ${PROBE_CONTROLS_MODES.join(', ')}, got "${value}"`);
  }
  return mode;
}

/** The report's `controls` block: the hash guards summarised, everything else verbatim. */
function controlsPayload(controls: ProbeControlsRecord) {
  const { hashGuards, ...rest } = controls;
  if (hashGuards.length === 0) {
    return rest;
  }
  const fellBack = hashGuards.filter(guard => guard.tree !== 'clean');
  return {
    ...rest,
    hashGuard: {
      guarded: hashGuards.length,
      clean: hashGuards.length - fellBack.length,
      dirty: fellBack.filter(guard => guard.tree === 'dirty').length,
      unavailable: fellBack.filter(guard => guard.tree === 'unavailable').length,
      fellBack: fellBack.map(({ durationMs: _durationMs, ...guard }) => guard),
      totalDurationMs: hashGuards.reduce((total, guard) => total + guard.durationMs, 0),
    },
  };
}

function controlsRows(controls: ProbeControlsRecord): string[] {
  const rows = [kv('mode', controls.mode), kv('ledger', controls.ledger)];
  if (controls.hashGuards.length > 0) {
    const fellBack = controls.hashGuards.filter(guard => guard.tree !== 'clean');
    rows.push(
      kv('hash guard', `${controls.hashGuards.length - fellBack.length} clean of ${controls.hashGuards.length}`),
      ...fellBack.map(
        guard => `  ${kv(`${guard.mutation.feature}/${guard.mutation.probe}`, `${guard.tree}: ${guard.difference}`)}`,
      ),
    );
  }
  if (controls.endSweep) {
    const { ran, skipped, failures } = controls.endSweep;
    rows.push(
      kv('end sweep', ran ? `${failures.length} failure(s)` : `not run — ${skipped}`),
      ...failures.map(failure => `  ${kv(`${failure.feature}/${failure.probe}`, failure.reason)}`),
    );
  }
  if (controls.endSweep?.inOneSandbox) {
    rows.push(kv('in one sandbox', controls.endSweep.inOneSandbox));
  }
  if (controls.endSweep?.sequentialFrom) {
    const { feature, reason } = controls.endSweep.sequentialFrom;
    rows.push(kv('sequential from', `${feature} — ${reason}`));
  }
  if (controls.untrustedReason) {
    rows.push(kv('untrusted', controls.untrustedReason));
  }
  return rows;
}

function parseMaxMemory(value: string | undefined): number | undefined {
  const parsed = value === undefined ? undefined : Number(value);
  if (parsed !== undefined && (!Number.isInteger(parsed) || parsed < 1)) {
    throw new Error(`--max-memory must be a positive number of megabytes, got "${value}"`);
  }
  return parsed;
}

function parseTimeoutSeconds(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`--timeout must be a positive number of seconds, got "${value}"`);
  }
  return Math.round(parsed * 1000);
}
