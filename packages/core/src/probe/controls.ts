/**
 * How a `caught` mutation is validated against "the gate was red for another reason":
 *
 * - `full` (default) — every OTHER feature's baselines run as in-run controls after
 *   the mutation, on the sabotaged tree.
 * - `hash-sweep` — a mutation that restored its sandbox byte for byte skips the
 *   controls; one that did not falls back to them. The end sweep then runs.
 * - `sweep-only` — no in-run controls. The end sweep is what vouches for the machine.
 */
export const PROBE_CONTROLS_MODES = ['full', 'hash-sweep', 'sweep-only'] as const;
export type ProbeControlsMode = (typeof PROBE_CONTROLS_MODES)[number];

/**
 * How the healthy probes run in `sweep-only`, where all of them run twice: next to the
 * mutations, and again after the last one (the end sweep).
 *
 * - `one-by-one` (default) — both times one after the other, in one sandbox. The reference.
 * - `safe` — the first time side by side, every feature in its own sandbox; the end sweep
 *   as in `one-by-one`.
 * - `fast` — both times side by side, every feature in its own fresh sandbox. No feature
 *   ever meets what another one left in the repo, so `one-by-one` must still run regularly.
 */
export const HEALTHY_MODES = ['one-by-one', 'safe', 'fast'] as const;
export type HealthyMode = (typeof HEALTHY_MODES)[number];

/** What the `hash-sweep` guard concluded about one mutation's sandbox. */
export type ProbeHashGuard = {
  runIndex: number;
  mutation: { feature: string; probe: string };
  tree: 'clean' | 'dirty' | 'unavailable';
  difference?: string;
  durationMs: number;
};

export type ProbeSweepFailure = { feature: string; probe: string; reason: string };

/**
 * The end sweep: every healthy probe again, in fresh sandboxes, after the last
 * mutation finished. Without in-run controls this is what shows that the machine did
 * not degrade during the matrix (disk full, collected store paths, a poisoned cache),
 * which would turn gates red without any sabotage.
 */
export type ProbeEndSweep = {
  runIndex: number;
  ran: boolean;
  skipped?: string;
  failures: ProbeSweepFailure[];
};

export type ProbeControlsRecord = {
  mode: ProbeControlsMode;
  /** `untrusted`: no verdict of this run may be relied on (see `untrustedReason`). */
  ledger: 'trusted' | 'untrusted';
  untrustedReason?: string;
  hashGuards: ProbeHashGuard[];
  /** Present when another healthy mode than `one-by-one` was asked for. */
  healthy?: {
    /** The mode that ran. */
    mode: HealthyMode;
    /** Why it is `one-by-one` all the same. */
    because?: string;
    /** Why probes running side by side shared the machine's `/tmp`; absent when they did not. */
    sharedTmp?: string;
  };
  endSweep?: ProbeEndSweep;
};

/** The one legitimate reason not to sweep: no mutation verdict needs vouching for. */
export const NOTHING_TO_SWEEP = 'the matrix contained no mutation run to bound';

/** Fold a finished (or impossible) sweep into the ledger's trust. */
export function settleEndSweep(controls: ProbeControlsRecord, sweep: ProbeEndSweep): void {
  controls.endSweep = sweep;
  if (sweep.failures.length > 0) {
    controls.ledger = 'untrusted';
    controls.untrustedReason =
      'the end sweep failed on the healthy tree, so no verdict in this ledger can be trusted: ' +
      sweep.failures.map(failure => `${failure.feature}/${failure.probe}: ${failure.reason}`).join('; ');
  } else if (sweep.skipped !== undefined && sweep.skipped !== NOTHING_TO_SWEEP) {
    controls.ledger = 'untrusted';
    controls.untrustedReason = `the end sweep could not run: ${sweep.skipped}`;
  }
}
