import type { ProbeFeatureIdentity } from '@cyanprint/contracts';
import { sha256 } from '../util';
import { featureLabel, type ProbeExecutionSpan, type ProbeRole } from './executor';
import type { Footprint } from './footprint';
import type { ProbeSource, ResolvedFeatureProbes } from './matrix';
import { identifyProbeCode, type ProbeCode } from './probe-code';
import { gitTreeForRepositoryRoot } from './sandbox';

/**
 * How a run went, next to (never part of) its verdicts: where the time went, and for
 * every probe the facts a consumer needs to decide whether an earlier proof still
 * covers it. The engine draws no such conclusion itself.
 *
 * What is NOT here: which files a command read. Nothing short of tracing every process
 * tells, so the honest answer is the whole tree.
 */
export type ProbeRunDetails = {
  totalMs: number;
  /** Snapshot and `setup.pre`, before the first probe. */
  setupMs: number;
  endSweepMs?: number;
  environment: {
    bun: string;
    platform: string;
    /** Which tools the commands could find: a hash of `PATH`. In a Nix shell its entries pin tool versions. */
    pathSha256: string;
    /**
     * Git tree id of the probed commit: every tracked byte before `setup.pre`. Absent when the
     * repo is no git repository of its own, git could not name the tree, or HEAD moved while the
     * matrix ran.
     */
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
        /** Commands the probe gave `repo.exec`; absent when it was killed. */
        commands?: string[];
        footprint?: Footprint;
      }>;
    }
  >;
};

/**
 * What the probes are about to run. Report detail only: what cannot be read is left out and never
 * fails the run. Taken before and after the matrix, because it may
 * change under it.
 */
export type ProbeInputs = { code: Map<string, ProbeCode>; trackedTree?: string };

export async function identifyInputs(repoPath: string, features: ResolvedFeatureProbes[]): Promise<ProbeInputs> {
  const files = new Set(
    features.flatMap(feature =>
      feature.probes.flatMap(({ source }) => (source?.kind === 'file' ? [source.modulePath] : [])),
    ),
  );
  return {
    code: new Map(await Promise.all([...files].map(async file => [file, await identifyProbeCode(file)] as const))),
    trackedTree: await gitTreeForRepositoryRoot(repoPath).catch(() => undefined),
  };
}

export function buildRunDetails(args: {
  features: ResolvedFeatureProbes[];
  spans: ProbeExecutionSpan[];
  startedAt: number;
  before: ProbeInputs;
  after: ProbeInputs;
}): ProbeRunDetails {
  const { features, spans, startedAt, before, after } = args;
  const endedAt = Date.now();
  const codeOf = (source: ProbeSource | undefined): ProbeCode | undefined => {
    if (source?.kind !== 'file') {
      return {};
    }
    const code = before.code.get(source.modulePath);
    return code?.sha256 === after.code.get(source.modulePath)?.sha256 ? code : undefined;
  };
  const sweep = spans.filter(span => span.role === 'sweep');
  return {
    totalMs: endedAt - startedAt,
    setupMs: Math.min(endedAt, ...spans.map(span => span.startedAt)) - startedAt,
    ...(sweep.length > 0
      ? {
          endSweepMs: Math.max(...sweep.map(span => span.endedAt)) - Math.min(...sweep.map(span => span.startedAt)),
        }
      : {}),
    environment: {
      bun: Bun.version,
      platform: `${process.platform}-${process.arch}`,
      pathSha256: sha256(process.env.PATH ?? ''),
      ...(before.trackedTree && before.trackedTree === after.trackedTree ? { trackedTree: before.trackedTree } : {}),
    },
    probes: features.flatMap(({ feature, probes }) =>
      probes.map(({ probe, source }) => {
        const code = codeOf(source);
        return {
          ...feature,
          probe: probe.name,
          ...(code ? { code } : {}),
          runs: spans
            .filter(span => span.feature === featureLabel(feature) && span.probe === probe.name)
            .toSorted((left, right) => left.startedAt - right.startedAt)
            .map(span => ({
              role: span.role,
              startedMs: span.startedAt - startedAt,
              durationMs: span.endedAt - span.startedAt,
              ...(span.commands ? { commands: span.commands } : {}),
              ...(span.footprint ? { footprint: span.footprint } : {}),
            })),
        };
      }),
    ),
  };
}
