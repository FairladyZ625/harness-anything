import type * as OperationalStatus from "@harness-anything/kernel/internal/domain/operational-status.ts";
// Phase-resolved timing for one CLI invocation, rebuilt from zero after the reset removed the
// previous HA_TIMING surface. Off unless HA_CLI_TIMING=1.
//
// Every boundary is anchored on an action the measured process itself takes -- entry into main,
// return from the parser, return from the transport, return from the renderer. Nothing here
// schedules a timer or waits for a wall-clock instant, which is what
// dec_9B75595FC45E01DDFD0938FE95 forbids for observed intermediate state.
//
// The record leaves on stderr, never stdout, so a --json invocation still
// prints exactly one receipt line whether timing is on or off.
import { firstCliCommandIndex } from "./command-index.ts";

export type CliTimingPhase = OperationalStatus.CliTimingPhase;

export type CliDaemonRoundTrip = {
  readonly method: string;
  readonly startedAtEpochMs: number;
  readonly endedAtEpochMs: number;
  readonly roundTripMs: number;
};

const enabled = process.env.HA_CLI_TIMING === "1",
  sha = enabled ? (process.env.HA_CLI_TIMING_SHA ?? null) : null,
  phases = enabled ? { spawn: 0, parse: 0, dispatch: 0, daemonRoundTrip: 0, render: 0 } : null,
  roundTrips: CliDaemonRoundTrip[] | null = enabled ? [] : null;
let startedAtEpochMs = 0,
  taskStartedAtEpochMs = 0;

// performance.now() is measured from process start, so the value read on entry to main IS the
// spawn phase: interpreter boot plus the thin entry's static module graph. It is read, not
// scheduled.
export function beginCliTiming(): void {
  if (!enabled && process.env.HARNESS_TASK_BOUND !== "1") return;
  startedAtEpochMs = Date.now();
  const inheritedTaskStart = Number(process.env.HA_TASK_STARTED_AT_EPOCH_MS);
  taskStartedAtEpochMs =
    Number.isFinite(inheritedTaskStart) && inheritedTaskStart > 0 ? inheritedTaskStart : startedAtEpochMs;
  if (phases === null) return;
  phases.spawn = performance.now();
}

export function cliPhaseStart(): number {
  return enabled ? performance.now() : 0;
}

export function cliPhaseEnd(phase: CliTimingPhase, startedAt: number): void {
  if (phases === null) return;
  phases[phase] += performance.now() - startedAt;
}

// daemonRequestTimer is undefined when timing is off, so client.ts keeps the original transport
// reference and creates no wrapper. When enabled, every daemon branch uses the returned reference,
// so a command that makes three round trips accumulates three.
export function timedDaemonRequest<Args extends unknown[], Result>(
  request: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  const activePhases = phases!,
    activeRoundTrips = roundTrips!;
  return async (...args: Args): Promise<Result> => {
    const startedAt = performance.now(),
      startedAtEpoch = Date.now();
    try {
      return await request(...args);
    } finally {
      const roundTripMs = performance.now() - startedAt;
      activePhases.daemonRoundTrip += roundTripMs;
      activeRoundTrips.push({
        method: String(args[1] ?? "unknown"),
        startedAtEpochMs: startedAtEpoch,
        endedAtEpochMs: Date.now(),
        roundTripMs: round(roundTripMs),
      });
    }
  };
}

export const daemonRequestTimer: typeof timedDaemonRequest | undefined = enabled ? timedDaemonRequest : undefined;

// `ha task show task-1 --json` is the same measured command as `ha task show task-2 --json`; the
// label is the command surface, not the arguments, so a measurement can group samples. The domain
// comes from the same scanner the dispatcher uses, so `--root <path>` contributes its path to
// neither.
export function cliCommandLabel(argv: readonly string[]): string {
  const index = firstCliCommandIndex(argv);
  if (index < 0) return argv.includes("--help") ? "--help" : "(none)";
  const domain = argv[index] ?? "(none)",
    verb = argv[index + 1];
  return verb === undefined || verb.startsWith("-") ? domain : `${domain} ${verb}`;
}

// dispatch is reported with the daemon round trip removed, so the five phases partition the
// invocation instead of counting the wire time twice. unattributedMs is the remainder that no
// instrumented boundary claims -- it is reported rather than hidden, because a large remainder is
// itself the finding when a production trace and a microbenchmark disagree by an order of
// magnitude.
export function finishCliTiming(argv: readonly string[], exitCode: number): void {
  if (!enabled && process.env.HARNESS_TASK_BOUND !== "1") return;
  const totalMs = performance.now(),
    stepSeconds = Math.floor(totalMs / 1_000),
    wallClock = {
      stepSeconds,
      taskElapsedSeconds: Math.max(stepSeconds, Math.floor((Date.now() - taskStartedAtEpochMs) / 1_000)),
    };
  const line =
    phases === null || roundTrips === null
      ? argv.includes("--json")
        ? `${JSON.stringify({ schema: "ha-cli-wall-clock/v1", wallClock })}\n`
        : `[wall_clock: step=${wallClock.stepSeconds}s | task_elapsed=${wallClock.taskElapsedSeconds}s]\n`
      : diagnosticLine(argv, exitCode, totalMs, wallClock, phases, roundTrips);
  process.stderr.write(line);
}

type PhaseTimings = NonNullable<typeof phases>;
function diagnosticLine(
  argv: readonly string[],
  exitCode: number,
  totalMs: number,
  wallClock: { stepSeconds: number; taskElapsedSeconds: number },
  phases: PhaseTimings,
  roundTrips: CliDaemonRoundTrip[],
): string {
  const dispatchMs = Math.max(0, phases.dispatch - phases.daemonRoundTrip),
    attributed = phases.spawn + phases.parse + dispatchMs + phases.daemonRoundTrip + phases.render,
    record = {
      schema: "ha-cli-timing/v2",
      command: cliCommandLabel(argv),
      totalMs: round(totalMs),
      wallClock,
      phases: {
        spawn: round(phases.spawn),
        parse: round(phases.parse),
        dispatch: round(dispatchMs),
        daemonRoundTrip: round(phases.daemonRoundTrip),
        render: round(phases.render),
      },
      unattributedMs: round(Math.max(0, totalMs - attributed)),
      // The daemon reply carries no server-side service time, so a CLI process cannot observe the
      // handler split in band. It stays null here and the measurer joins daemonRequests against
      // the daemon connection log, which is the same source tools/measure-gui-read-baseline.mjs
      // uses for handler duration. When the reply gains a service-time field this becomes a
      // populated number and no consumer schema changes.
      daemonHandlerMs: null,
      daemonRequests: roundTrips,
      exitCode,
      sha,
      pid: process.pid,
      node: process.version,
      startedAtEpochMs,
      endedAtEpochMs: Date.now(),
    };
  return `${JSON.stringify(record)}\n`;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
