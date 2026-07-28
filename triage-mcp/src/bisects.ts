import type {
  CompilerIdentity,
  TypeScriptVersionCatalog,
} from "./compilers.js";
import { assertCondition, TriageError } from "./errors.js";
import { createOpaqueId, isOpaqueId } from "./ids.js";
import type {
  ScenarioRunResult,
  ScenarioVersionRunEvidence,
} from "./scenarios.js";

export type BisectGranularity = "release" | "nightly" | "commit";
export type BisectMark = "good" | "bad" | "inconclusive";
export type BisectStatus =
  | "ready"
  | "awaiting-mark"
  | "complete"
  | "max-steps-reached";

export interface BisectVersionSource {
  getTypeScriptVersionCatalog(): Promise<TypeScriptVersionCatalog>;
}

export interface BisectScenarioRunner {
  runVersion(
    scenarioId: string,
    requestedVersion: string,
  ): Promise<ScenarioVersionRunEvidence>;
}

interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly (number | string)[];
}

interface CandidateSet {
  knownGood: string;
  knownBad: string;
  candidates: readonly string[];
}

interface ConciseRunEvidence {
  exitCode: number | null;
  exitReason: string;
  diagnosticCodes: number[];
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number | null;
}

interface ConciseVersionEvidence {
  version: string;
  compiler: CompilerIdentity;
  expectation: ScenarioVersionRunEvidence["expectation"];
  run: ConciseRunEvidence;
  classification: "good" | "bad";
  observedAt: string;
}

interface BisectHistoryEntry {
  step: number;
  version: string;
  compiler: CompilerIdentity;
  expectation: ScenarioVersionRunEvidence["expectation"];
  run: ConciseRunEvidence;
  runAt: string;
  result?: BisectMark;
  markedAt?: string;
}

interface PendingStep {
  index: number;
  historyIndex: number;
  evidence: ScenarioVersionRunEvidence;
}

interface EndpointRunEvidence extends ScenarioVersionRunEvidence {
  observedAt: string;
}

interface BisectState {
  bisectId: string;
  scenarioId: string;
  granularity: "release" | "nightly";
  maxSteps: number;
  candidates: readonly string[];
  lowerIndex: number;
  upperIndex: number;
  excluded: Set<number>;
  status: BisectStatus;
  history: BisectHistoryEntry[];
  lowerEvidence: ConciseVersionEvidence;
  upperEvidence: ConciseVersionEvidence;
  endpointEvidence: {
    knownGood: EndpointRunEvidence;
    knownBad: EndpointRunEvidence;
  };
  runningIndex?: number;
  pending?: PendingStep;
  createdAt: string;
  updatedAt: string;
}

const MAX_CANDIDATES = 10_000;
const MAX_BOUNDARY_LENGTH = 100;
const exactSemVerPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const nightlyPattern = /^\d+\.\d+\.\d+-dev\.\d{8}(?:\.\d+)?$/u;

function parseSemVer(value: string): ParsedSemVer | undefined {
  const match = exactSemVerPattern.exec(value);
  if (!match) return undefined;
  const prerelease = match[4]
    ? match[4].split(".").map((identifier) =>
        /^\d+$/u.test(identifier) ? Number(identifier) : identifier,
      )
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

export function compareSemVer(left: string, right: string): number {
  const parsedLeft = parseSemVer(left);
  const parsedRight = parseSemVer(right);
  assertCondition(
    parsedLeft && parsedRight,
    "INVALID_SEMVER",
    "Version comparison requires exact SemVer versions",
  );
  for (const key of ["major", "minor", "patch"] as const) {
    if (parsedLeft[key] !== parsedRight[key]) {
      return parsedLeft[key] < parsedRight[key] ? -1 : 1;
    }
  }
  if (parsedLeft.prerelease.length === 0) {
    return parsedRight.prerelease.length === 0 ? 0 : 1;
  }
  if (parsedRight.prerelease.length === 0) return -1;
  const length = Math.max(
    parsedLeft.prerelease.length,
    parsedRight.prerelease.length,
  );
  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = parsedLeft.prerelease[index];
    const rightIdentifier = parsedRight.prerelease[index];
    if (leftIdentifier === undefined) return -1;
    if (rightIdentifier === undefined) return 1;
    if (leftIdentifier === rightIdentifier) continue;
    if (typeof leftIdentifier === "number") {
      return typeof rightIdentifier === "number"
        ? leftIdentifier < rightIdentifier
          ? -1
          : 1
        : -1;
    }
    if (typeof rightIdentifier === "number") return 1;
    return leftIdentifier < rightIdentifier ? -1 : 1;
  }
  return 0;
}

function resolveBoundary(
  request: string,
  label: "knownGood" | "knownBad",
  catalog: TypeScriptVersionCatalog,
): string {
  assertCondition(
    request.length > 0 && request.length <= MAX_BOUNDARY_LENGTH,
    "INVALID_BISECT_BOUNDARY",
    `${label} must be between 1 and ${MAX_BOUNDARY_LENGTH} characters`,
  );
  const resolved = Object.prototype.hasOwnProperty.call(catalog.distTags, request)
    ? catalog.distTags[request]
    : request;
  assertCondition(
    typeof resolved === "string" &&
      parseSemVer(resolved) !== undefined &&
      catalog.versions.includes(resolved),
    "BISECT_BOUNDARY_NOT_FOUND",
    `${label} did not resolve to an official TypeScript npm version`,
    { boundary: label, requestedVersion: request },
  );
  return resolved;
}

export function buildBisectCandidates(input: {
  catalog: TypeScriptVersionCatalog;
  knownGood: string;
  knownBad: string;
  granularity: "release" | "nightly";
}): CandidateSet {
  assertCondition(
    input.catalog.versions.length <= 20_000,
    "INVALID_VERSION_CATALOG",
    "TypeScript registry metadata contained an unreasonable number of versions",
  );
  const knownGood = resolveBoundary(
    input.knownGood,
    "knownGood",
    input.catalog,
  );
  const knownBad = resolveBoundary(input.knownBad, "knownBad", input.catalog);
  const order = compareSemVer(knownGood, knownBad);
  assertCondition(
    order < 0,
    "INVALID_BISECT_BOUNDARIES",
    order === 0
      ? "Bisect boundaries must resolve to different versions"
      : "knownGood must precede knownBad in SemVer order",
    { knownGood, knownBad },
  );

  if (input.granularity === "release") {
    assertCondition(
      parseSemVer(knownGood)?.prerelease.length === 0 &&
        parseSemVer(knownBad)?.prerelease.length === 0,
      "INVALID_BISECT_BOUNDARY",
      "Release bisection boundaries must resolve to stable exact releases",
      { knownGood, knownBad },
    );
  }

  const candidates = [...new Set(input.catalog.versions)]
    .filter((version) => {
      const parsed = parseSemVer(version);
      if (!parsed) return false;
      if (
        compareSemVer(version, knownGood) < 0 ||
        compareSemVer(version, knownBad) > 0
      ) {
        return false;
      }
      if (input.granularity === "release") {
        return parsed.prerelease.length === 0;
      }
      return (
        version === knownGood ||
        version === knownBad ||
        nightlyPattern.test(version)
      );
    })
    .sort(compareSemVer);

  assertCondition(
    candidates.length <= MAX_CANDIDATES,
    "BISECT_CANDIDATE_LIMIT",
    `Bisect candidate set exceeded ${MAX_CANDIDATES} versions`,
  );
  assertCondition(
    candidates.length >= 3,
    "INSUFFICIENT_BISECT_CANDIDATES",
    "Bisect boundaries must contain at least one eligible interior version",
    { knownGood, knownBad, candidateCount: candidates.length },
  );
  assertCondition(
    candidates[0] === knownGood && candidates.at(-1) === knownBad,
    "INVALID_BISECT_CANDIDATES",
    "Resolved boundaries were not retained in the candidate set",
  );
  return {
    knownGood,
    knownBad,
    candidates: Object.freeze(candidates),
  };
}

function conciseRun(run: ScenarioRunResult): ConciseRunEvidence {
  return {
    exitCode: run.exitCode,
    exitReason: run.exitReason,
    diagnosticCodes: [
      ...new Set(
        run.diagnostics.flatMap((diagnostic) =>
          diagnostic.code === undefined ? [] : [diagnostic.code],
        ),
      ),
    ].sort((left, right) => left - right),
    stdoutTruncated: run.stdoutTruncated === true,
    stderrTruncated: run.stderrTruncated === true,
    durationMs: typeof run.durationMs === "number" ? run.durationMs : null,
  };
}

function conciseVersion(
  version: string,
  evidence: ScenarioVersionRunEvidence,
  classification: "good" | "bad",
  observedAt: string,
): ConciseVersionEvidence {
  return {
    version,
    compiler: evidence.compiler,
    expectation: evidence.expectation,
    run: conciseRun(evidence.run),
    classification,
    observedAt,
  };
}

function isConclusiveRun(evidence: ScenarioVersionRunEvidence): boolean {
  return (
    evidence.run.exitReason === "completed" &&
    evidence.run.stdoutTruncated !== true &&
    evidence.run.stderrTruncated !== true
  );
}

export class BisectService {
  readonly #versions: BisectVersionSource;
  readonly #scenarios: BisectScenarioRunner;
  readonly #bisects = new Map<string, BisectState>();

  constructor(
    versions: BisectVersionSource,
    scenarios: BisectScenarioRunner,
  ) {
    this.#versions = versions;
    this.#scenarios = scenarios;
  }

  async start(input: {
    scenarioId: string;
    knownGood: string;
    knownBad: string;
    granularity: BisectGranularity;
    maxSteps: number;
  }): Promise<object> {
    if (input.granularity === "commit") {
      throw new TriageError(
        "UNSUPPORTED_BISECT_GRANULARITY",
        "Commit bisection is unsupported in V1 because source-commit compiler acquisition and execution are outside the secure compiler boundary",
      );
    }
    assertCondition(
      input.granularity === "release" || input.granularity === "nightly",
      "INVALID_BISECT_GRANULARITY",
      "Bisect granularity must be release, nightly, or commit",
    );
    assertCondition(
      Number.isInteger(input.maxSteps) &&
        input.maxSteps >= 1 &&
        input.maxSteps <= 30,
      "INVALID_BISECT_MAX_STEPS",
      "maxSteps must be an integer between 1 and 30",
    );
    const candidateSet = buildBisectCandidates({
      catalog: await this.#versions.getTypeScriptVersionCatalog(),
      knownGood: input.knownGood,
      knownBad: input.knownBad,
      granularity: input.granularity,
    });

    const knownGoodRun = await this.#scenarios.runVersion(
      input.scenarioId,
      candidateSet.knownGood,
    );
    const knownGoodAt = new Date().toISOString();
    const knownBadRun = await this.#scenarios.runVersion(
      input.scenarioId,
      candidateSet.knownBad,
    );
    const knownBadAt = new Date().toISOString();
    assertCondition(
      isConclusiveRun(knownGoodRun) &&
        isConclusiveRun(knownBadRun) &&
        !knownGoodRun.expectation.matched &&
        knownBadRun.expectation.matched,
      "INVALID_BISECT_ENDPOINTS",
      "Both endpoints must complete without truncation, with the scenario expectation absent at knownGood and present at knownBad",
      {
        knownGood: {
          ...knownGoodRun,
          observedAt: knownGoodAt,
        },
        knownBad: {
          ...knownBadRun,
          observedAt: knownBadAt,
        },
      },
    );

    const now = new Date().toISOString();
    const bisectId = createOpaqueId("bisect");
    const endpointEvidence = {
      knownGood: { ...knownGoodRun, observedAt: knownGoodAt },
      knownBad: { ...knownBadRun, observedAt: knownBadAt },
    };
    const state: BisectState = {
      bisectId,
      scenarioId: input.scenarioId,
      granularity: input.granularity,
      maxSteps: input.maxSteps,
      candidates: candidateSet.candidates,
      lowerIndex: 0,
      upperIndex: candidateSet.candidates.length - 1,
      excluded: new Set<number>(),
      status: "ready",
      history: [],
      lowerEvidence: conciseVersion(
        candidateSet.knownGood,
        knownGoodRun,
        "good",
        knownGoodAt,
      ),
      upperEvidence: conciseVersion(
        candidateSet.knownBad,
        knownBadRun,
        "bad",
        knownBadAt,
      ),
      endpointEvidence,
      createdAt: now,
      updatedAt: now,
    };
    this.#bisects.set(bisectId, state);
    return {
      ...this.#summary(state),
      endpointEvidence,
    };
  }

  async runStep(input: { bisectId: string }): Promise<object> {
    const state = this.#get(input.bisectId);
    assertCondition(
      state.status !== "awaiting-mark",
      "BISECT_STEP_AWAITING_MARK",
      "The pending bisect step must be marked before another version can run",
    );
    assertCondition(
      state.runningIndex === undefined,
      "BISECT_STEP_RUNNING",
      "A bisect midpoint is already running",
    );
    assertCondition(
      state.status !== "complete",
      "BISECT_COMPLETE",
      "Bisect is already complete",
    );
    assertCondition(
      state.status !== "max-steps-reached",
      "BISECT_MAX_STEPS_REACHED",
      "Bisect cannot run another version after maxSteps is exhausted",
    );
    assertCondition(
      state.history.length < state.maxSteps,
      "BISECT_MAX_STEPS_REACHED",
      "Bisect cannot run another version after maxSteps is exhausted",
    );

    const active = this.#activeIndices(state);
    assertCondition(
      active.length > 2,
      "BISECT_COMPLETE",
      "Bisect has no remaining interior candidate",
    );
    const index = active[Math.floor((active.length - 1) / 2)];
    assertCondition(
      index !== undefined &&
        index !== state.lowerIndex &&
        index !== state.upperIndex,
      "INVALID_BISECT_STATE",
      "Bisect midpoint selection did not produce an interior candidate",
    );
    const version = state.candidates[index];
    assertCondition(
      version !== undefined,
      "INVALID_BISECT_STATE",
      "Bisect midpoint version was missing",
    );
    state.runningIndex = index;
    let evidence: ScenarioVersionRunEvidence;
    try {
      evidence = await this.#scenarios.runVersion(
        state.scenarioId,
        version,
      );
    } finally {
      delete state.runningIndex;
    }
    const runAt = new Date().toISOString();
    const historyIndex = state.history.length;
    state.history.push({
      step: historyIndex + 1,
      version,
      compiler: evidence.compiler,
      expectation: evidence.expectation,
      run: conciseRun(evidence.run),
      runAt,
    });
    state.pending = { index, historyIndex, evidence };
    state.status = "awaiting-mark";
    state.updatedAt = runAt;
    return {
      ...this.#summary(state),
      step: {
        step: historyIndex + 1,
        version,
        compiler: evidence.compiler,
        expectation: evidence.expectation,
        run: evidence.run,
        runAt,
      },
    };
  }

  markStep(input: {
    bisectId: string;
    result: BisectMark;
  }): object {
    const state = this.#get(input.bisectId);
    assertCondition(
      input.result === "good" ||
        input.result === "bad" ||
        input.result === "inconclusive",
      "INVALID_BISECT_MARK",
      "Bisect result must be good, bad, or inconclusive",
    );
    assertCondition(
      state.status === "awaiting-mark" && state.pending,
      "BISECT_STEP_NOT_PENDING",
      "Run one bisect step before marking a result",
    );
    const pending = state.pending;
    const history = state.history[pending.historyIndex];
    assertCondition(
      history,
      "INVALID_BISECT_STATE",
      "Pending bisect history was missing",
    );
    const markedAt = new Date().toISOString();
    history.result = input.result;
    history.markedAt = markedAt;
    if (input.result === "good") {
      state.lowerIndex = pending.index;
      state.lowerEvidence = conciseVersion(
        history.version,
        pending.evidence,
        "good",
        markedAt,
      );
    } else if (input.result === "bad") {
      state.upperIndex = pending.index;
      state.upperEvidence = conciseVersion(
        history.version,
        pending.evidence,
        "bad",
        markedAt,
      );
    } else {
      state.excluded.add(pending.index);
    }
    delete state.pending;
    state.updatedAt = markedAt;

    const remaining = this.#activeIndices(state).length;
    state.status =
      remaining <= 2
        ? "complete"
        : state.history.length >= state.maxSteps
          ? "max-steps-reached"
          : "ready";
    return this.#summary(state);
  }

  #get(bisectId: string): BisectState {
    assertCondition(
      isOpaqueId(bisectId, "bisect"),
      "INVALID_BISECT_ID",
      "Bisect ID is malformed",
    );
    const state = this.#bisects.get(bisectId);
    assertCondition(state, "BISECT_NOT_FOUND", "Bisect does not exist");
    return state;
  }

  #activeIndices(state: BisectState): number[] {
    const active: number[] = [];
    for (let index = state.lowerIndex; index <= state.upperIndex; index += 1) {
      if (!state.excluded.has(index)) active.push(index);
    }
    return active;
  }

  #summary(state: BisectState): object {
    const remainingCandidateCount = this.#activeIndices(state).length;
    const history = state.history.map((entry) => ({
      ...entry,
      result: entry.result ?? null,
      markedAt: entry.markedAt ?? null,
    }));
    return {
      bisectId: state.bisectId,
      scenarioId: state.scenarioId,
      granularity: state.granularity,
      status: state.status,
      bounds: {
        lastKnownGood: state.lowerEvidence,
        firstKnownBad: state.upperEvidence,
      },
      remainingCandidateCount,
      stepCount: state.history.length,
      maxSteps: state.maxSteps,
      history,
      ...(state.status === "complete"
        ? {
            result: {
              lastKnownGood: state.lowerEvidence,
              firstKnownBad: state.upperEvidence,
            },
          }
        : {}),
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    };
  }
}
