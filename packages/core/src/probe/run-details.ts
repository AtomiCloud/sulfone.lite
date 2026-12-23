import type { ProbeFeatureIdentity } from '@cyanprint/contracts';
import { sha256 } from '../util';
import type { Footprint } from './footprint';
import { featureLabel, type ProbeSource, type ResolvedFeatureProbes } from './matrix';
import { identifyProbeCode, type ProbeCode } from './probe-code';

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
  footprint?: Footprint;
};

/**
 * How a run went, next to (never part of) its verdicts: where the time went, and for
 * every probe the facts a consumer needs to decide whether an earlier proof still
 * covers it. The engine draws no such conclusion itself.
 *
 * What is NOT here: which files a command read. Nothing short of tracing every process
 * tells, so the honest answer is the whole tree — and `environment.trackedTree` covers
 * only its tracked files, not ignored ones that `setup.pre` produced.
 */
export type ProbeRunDetails = {
  parallelism: number;
  /** Most memory the probes running at once were expected to need together; absent when nothing limited it. */
  memoryLimitMb?: number;
  /** Every probe plus the engine's own process, at their fullest moment together; no setup or git commands. */
  footprint?: Footprint;
  totalMs: number;
  /** Snapshot and `setup.pre`, before the first probe. */
  setupMs: number;
  endSweepMs?: number;
  /**
   * Present when the probes shared the machine's `/tmp` and `TMPDIR`, and why. With more
   * than one at a time, one probe's files there could then hide another's failure.
   */
  sharedTmp?: string;
  environment: {
    bun: string;
    platform: string;
    /** Which tools the commands could find: a hash of `PATH`. In a Nix shell its entries pin tool versions. */
    pathSha256: string;
    /** Git tree id of the sealed snapshot: every TRACKED byte the probes ran against. */
    trackedTree?: string;
  };
  probes: Array<
    ProbeFeatureIdentity & {
      probe: string;
      /** Absent when the source changed while the matrix ran: it is unknown which version did. */
      code?: ProbeCode;
      runs: Array<{
        role: ProbeRole;
        startedMs: number;
        durationMs: number;
        commands?: string[];
        footprint?: Footprint;
      }>;
    }
  >;
};

/** Identity of every probe's code, by definition file; built-ins have none of their own. */
export type CodeIdentities = Map<string, ProbeCode>;

export async function identifyCode(features: ResolvedFeatureProbes[]): Promise<CodeIdentities> {
  const files = new Set(
    features.flatMap(feature =>
      feature.probes.flatMap(({ source }) => (source?.kind === 'file' ? [source.modulePath] : [])),
    ),
  );
  return new Map(await Promise.all([...files].map(async file => [file, await identifyProbeCode(file)] as const)));
}

export async function buildRunDetails(args: {
  features: ResolvedFeatureProbes[];
  spans: ProbeExecutionSpan[];
  startedAt: number;
  parallelism: number;
  memoryLimitMb?: number;
  footprint?: Footprint;
  setupMs: number;
  endSweepMs?: number;
  sharedTmp?: string;
  trackedTree?: string;
  /** From before the first probe ran. */
  code: CodeIdentities;
}): Promise<ProbeRunDetails> {
  const codeNow = await identifyCode(args.features);
  const codeOf = (source: ProbeSource | undefined): ProbeCode | undefined => {
    if (source?.kind !== 'file') {
      return {};
    }
    const before = args.code.get(source.modulePath);
    return before?.sha256 === codeNow.get(source.modulePath)?.sha256 ? before : undefined;
  };
  const probes = args.features.flatMap(feature =>
    feature.probes.map(({ probe, source }) => {
      const label = featureLabel(feature.feature);
      const spans = args.spans.filter(span => span.feature === label && span.probe === probe.name);
      const code = codeOf(source);
      return {
        ...feature.feature,
        probe: probe.name,
        ...(code ? { code } : {}),
        runs: spans
          .toSorted((left, right) => left.startedAt - right.startedAt)
          .map(span => ({
            role: span.role,
            startedMs: span.startedAt - args.startedAt,
            durationMs: span.endedAt - span.startedAt,
            ...(span.commands ? { commands: span.commands } : {}),
            ...(span.footprint ? { footprint: span.footprint } : {}),
          })),
      };
    }),
  );
  return {
    parallelism: args.parallelism,
    ...(args.memoryLimitMb === undefined ? {} : { memoryLimitMb: args.memoryLimitMb }),
    ...(args.footprint ? { footprint: args.footprint } : {}),
    totalMs: Date.now() - args.startedAt,
    setupMs: args.setupMs,
    ...(args.endSweepMs === undefined ? {} : { endSweepMs: args.endSweepMs }),
    ...(args.sharedTmp === undefined ? {} : { sharedTmp: args.sharedTmp }),
    environment: {
      bun: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      pathSha256: sha256(process.env.PATH ?? ''),
      ...(args.trackedTree ? { trackedTree: args.trackedTree } : {}),
    },
    probes,
  };
}
