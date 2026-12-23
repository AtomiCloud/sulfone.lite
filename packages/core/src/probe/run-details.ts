import type { ProbeFeatureIdentity } from '@cyanprint/contracts';
import { sha256 } from '../util';
import { featureLabel, type ResolvedFeatureProbes } from './matrix';
import { identifyProbeCode, type ProbeCode } from './probe-code';
import type { ReusedCommand } from './shared-command';

/** `control`: a healthy probe on a sabotaged tree. `sweep`: a healthy probe again, after the last mutation. */
export type ProbeRole = 'baseline' | 'mutation' | 'control' | 'sweep';

/** One execution of one probe. */
export type ProbeExecutionSpan = {
  runIndex: number;
  role: ProbeRole;
  feature: string;
  probe: string;
  startedAt: number;
  endedAt: number;
  /** Commands the probe ran; absent when it was killed. */
  commands?: string[];
  /** Its first command's result came from another healthy probe of the same pass. */
  reused?: ReusedCommand;
};

/**
 * How a run went, next to (never part of) its verdicts: where the time went, and for
 * every probe the facts a consumer needs to decide whether an earlier proof still
 * covers it. The engine draws no such conclusion itself.
 *
 * What is NOT here: which files a command read. Nothing short of tracing every process
 * tells, so `environment.snapshotTree` — the whole probed tree — is the honest answer.
 */
export type ProbeRunDetails = {
  parallelism: number;
  totalMs: number;
  /** Snapshot and `setup.pre`, before the first probe. */
  setupMs: number;
  endSweepMs?: number;
  environment: {
    bun: string;
    platform: string;
    /** Which tools the commands could find: a hash of `PATH`. In a Nix shell its entries pin tool versions. */
    pathSha256: string;
    /** Git tree id of the sealed snapshot: every tracked byte the probes ran against. */
    snapshotTree?: string;
  };
  probes: Array<
    ProbeFeatureIdentity & {
      probe: string;
      code: ProbeCode;
      commands?: string[];
      runs: Array<{ role: ProbeRole; startedMs: number; durationMs: number; reused?: ReusedCommand }>;
    }
  >;
};

export async function buildRunDetails(args: {
  features: ResolvedFeatureProbes[];
  spans: ProbeExecutionSpan[];
  startedAt: number;
  parallelism: number;
  setupMs: number;
  endSweepMs?: number;
  snapshotTree?: string;
}): Promise<ProbeRunDetails> {
  const probes = await Promise.all(
    args.features.flatMap(feature =>
      feature.probes.map(async ({ probe, source }) => {
        const label = featureLabel(feature.feature);
        const spans = args.spans.filter(span => span.feature === label && span.probe === probe.name);
        const commands = spans.find(span => span.commands)?.commands;
        return {
          ...feature.feature,
          probe: probe.name,
          code: await identifyProbeCode(source),
          ...(commands ? { commands } : {}),
          runs: spans
            .toSorted((left, right) => left.startedAt - right.startedAt)
            .map(span => ({
              role: span.role,
              startedMs: span.startedAt - args.startedAt,
              durationMs: span.endedAt - span.startedAt,
              ...(span.reused ? { reused: span.reused } : {}),
            })),
        };
      }),
    ),
  );
  return {
    parallelism: args.parallelism,
    totalMs: Date.now() - args.startedAt,
    setupMs: args.setupMs,
    ...(args.endSweepMs === undefined ? {} : { endSweepMs: args.endSweepMs }),
    environment: {
      bun: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      pathSha256: sha256(process.env.PATH ?? ''),
      ...(args.snapshotTree ? { snapshotTree: args.snapshotTree } : {}),
    },
    probes,
  };
}
