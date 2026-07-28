import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BisectService,
  buildBisectCandidates,
  compareSemVer,
  type BisectScenarioRunner,
  type BisectVersionSource,
} from "../src/bisects.js";
import type { TypeScriptVersionCatalog } from "../src/compilers.js";
import { TriageError } from "../src/errors.js";
import type { ScenarioVersionRunEvidence } from "../src/scenarios.js";

class FakeVersionSource implements BisectVersionSource {
  readonly catalog: TypeScriptVersionCatalog;
  calls = 0;

  constructor(versions: string[], distTags: Record<string, string> = {}) {
    this.catalog = {
      versions: Object.freeze([...versions]),
      distTags: Object.freeze({ ...distTags }),
    };
  }

  async getTypeScriptVersionCatalog(): Promise<TypeScriptVersionCatalog> {
    this.calls += 1;
    return this.catalog;
  }
}

class FakeScenarioRunner implements BisectScenarioRunner {
  readonly calls: string[] = [];
  readonly #badVersions: ReadonlySet<string>;

  constructor(badVersions: Iterable<string>) {
    this.#badVersions = new Set(badVersions);
  }

  async runVersion(
    _scenarioId: string,
    requestedVersion: string,
  ): Promise<ScenarioVersionRunEvidence> {
    this.calls.push(requestedVersion);
    const matched = this.#badVersions.has(requestedVersion);
    return {
      requestedVersion,
      compiler: {
        compilerId: `compiler_${requestedVersion.replaceAll(".", "_").padEnd(24, "x").slice(0, 24)}`,
        implementation: "tsc",
        requestedVersion,
        resolvedVersion: requestedVersion,
        integrity: `sha512-${requestedVersion}`,
        packageName: "typescript",
      },
      expectation: {
        matched,
        evidence: [`expectation ${matched ? "matched" : "did not match"}`],
      },
      run: {
        exitCode: matched ? 2 : 0,
        exitReason: "completed",
        diagnostics: matched ? [{ code: 2595 }] : [],
        stdout: matched ? `error TS2595 from ${requestedVersion}` : "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: 5,
      },
    };
  }
}

interface BisectResult {
  bisectId: string;
  status: string;
  remainingCandidateCount: number;
  stepCount: number;
  bounds: {
    lastKnownGood: { version: string };
    firstKnownBad: { version: string };
  };
  history: Array<{ version: string; result: string | null }>;
  step?: { version: string };
  result?: {
    lastKnownGood: { version: string };
    firstKnownBad: { version: string };
  };
}

test("SemVer ordering and release candidates do not use lexical ordering", () => {
  assert.ok(compareSemVer("5.10.0", "5.9.9") > 0);
  assert.ok(compareSemVer("5.5.0-dev.20240410", "5.5.0-dev.20240402") > 0);
  assert.ok(compareSemVer("5.5.0", "5.5.0-dev.20240410") > 0);

  const result = buildBisectCandidates({
    catalog: {
      versions: [
        "2.0.0",
        "1.10.0",
        "1.2.0",
        "1.10.0-beta",
        "1.0.0",
      ],
      distTags: { old: "1.0.0", latest: "2.0.0" },
    },
    knownGood: "old",
    knownBad: "latest",
    granularity: "release",
  });
  assert.deepEqual(result.candidates, ["1.0.0", "1.2.0", "1.10.0", "2.0.0"]);
  assert.equal(Object.isFrozen(result.candidates), true);
});

test("nightly candidates contain ordered dev builds and exact boundaries only", () => {
  const result = buildBisectCandidates({
    catalog: {
      versions: [
        "5.5.2",
        "5.5.0",
        "5.5.0-dev.20240410",
        "5.5.0-dev.20240410.1",
        "5.5.0-beta",
        "5.5.0-dev.20240402",
        "5.4.5",
      ],
      distTags: {},
    },
    knownGood: "5.4.5",
    knownBad: "5.5.2",
    granularity: "nightly",
  });
  assert.deepEqual(result.candidates, [
    "5.4.5",
    "5.5.0-dev.20240402",
    "5.5.0-dev.20240410",
    "5.5.0-dev.20240410.1",
    "5.5.2",
  ]);
});

test("candidate construction rejects missing, reversed, equal, and empty ranges", () => {
  const catalog = {
    versions: ["1.0.0", "2.0.0", "3.0.0"],
    distTags: {},
  };
  for (const [knownGood, knownBad, code] of [
    ["missing", "3.0.0", "BISECT_BOUNDARY_NOT_FOUND"],
    ["3.0.0", "1.0.0", "INVALID_BISECT_BOUNDARIES"],
    ["2.0.0", "2.0.0", "INVALID_BISECT_BOUNDARIES"],
    ["1.0.0", "2.0.0", "INSUFFICIENT_BISECT_CANDIDATES"],
  ] as const) {
    assert.throws(
      () =>
        buildBisectCandidates({
          catalog,
          knownGood,
          knownBad,
          granularity: "release",
        }),
      (error: unknown) =>
        error instanceof TriageError && error.code === code,
    );
  }
});

test("inconclusive removes only its midpoint and marked versions are never rerun", async () => {
  const versions = ["1.0.0", "2.0.0", "3.0.0", "4.0.0", "5.0.0"];
  const source = new FakeVersionSource(versions);
  const runner = new FakeScenarioRunner(["4.0.0", "5.0.0"]);
  const bisects = new BisectService(source, runner);
  const started = (await bisects.start({
    scenarioId: "scenario_test",
    knownGood: "1.0.0",
    knownBad: "5.0.0",
    granularity: "release",
    maxSteps: 10,
  })) as BisectResult;
  assert.match(started.bisectId, /^bisect_/u);
  assert.equal(started.status, "ready");
  assert.equal(started.remainingCandidateCount, 5);

  const first = (await bisects.runStep({
    bisectId: started.bisectId,
  })) as BisectResult;
  assert.equal(first.status, "awaiting-mark");
  assert.equal(first.step?.version, "3.0.0");
  await assert.rejects(
    bisects.runStep({ bisectId: started.bisectId }),
    (error: unknown) =>
      error instanceof TriageError &&
      error.code === "BISECT_STEP_AWAITING_MARK",
  );
  const afterInconclusive = bisects.markStep({
    bisectId: started.bisectId,
    result: "inconclusive",
  }) as BisectResult;
  assert.equal(afterInconclusive.status, "ready");
  assert.equal(afterInconclusive.remainingCandidateCount, 4);

  const second = (await bisects.runStep({
    bisectId: started.bisectId,
  })) as BisectResult;
  assert.equal(second.step?.version, "2.0.0");
  bisects.markStep({ bisectId: started.bisectId, result: "good" });

  const third = (await bisects.runStep({
    bisectId: started.bisectId,
  })) as BisectResult;
  assert.equal(third.step?.version, "4.0.0");
  const completed = bisects.markStep({
    bisectId: started.bisectId,
    result: "bad",
  }) as BisectResult;
  assert.equal(completed.status, "complete");
  assert.equal(completed.remainingCandidateCount, 2);
  assert.equal(completed.result?.lastKnownGood.version, "2.0.0");
  assert.equal(completed.result?.firstKnownBad.version, "4.0.0");
  assert.deepEqual(
    completed.history.map(({ version, result }) => ({ version, result })),
    [
      { version: "3.0.0", result: "inconclusive" },
      { version: "2.0.0", result: "good" },
      { version: "4.0.0", result: "bad" },
    ],
  );
  assert.deepEqual(runner.calls, [
    "1.0.0",
    "5.0.0",
    "3.0.0",
    "2.0.0",
    "4.0.0",
  ]);
});

test("maxSteps returns honest narrowed bounds without an exact result", async () => {
  const versions = [
    "1.0.0",
    "2.0.0",
    "3.0.0",
    "4.0.0",
    "5.0.0",
    "6.0.0",
  ];
  const runner = new FakeScenarioRunner(["5.0.0", "6.0.0"]);
  const bisects = new BisectService(
    new FakeVersionSource(versions),
    runner,
  );
  const started = (await bisects.start({
    scenarioId: "scenario_test",
    knownGood: "1.0.0",
    knownBad: "6.0.0",
    granularity: "release",
    maxSteps: 1,
  })) as BisectResult;
  const step = (await bisects.runStep({
    bisectId: started.bisectId,
  })) as BisectResult;
  assert.equal(step.step?.version, "3.0.0");
  const narrowed = bisects.markStep({
    bisectId: started.bisectId,
    result: "good",
  }) as BisectResult;
  assert.equal(narrowed.status, "max-steps-reached");
  assert.equal(narrowed.bounds.lastKnownGood.version, "3.0.0");
  assert.equal(narrowed.bounds.firstKnownBad.version, "6.0.0");
  assert.equal(narrowed.remainingCandidateCount, 4);
  assert.equal(narrowed.result, undefined);
  await assert.rejects(
    bisects.runStep({ bisectId: started.bisectId }),
    (error: unknown) =>
      error instanceof TriageError &&
      error.code === "BISECT_MAX_STEPS_REACHED",
  );
});

test("start verifies endpoint expectation semantics with structured evidence", async () => {
  const bisects = new BisectService(
    new FakeVersionSource(["1.0.0", "2.0.0", "3.0.0"]),
    new FakeScenarioRunner(["1.0.0", "3.0.0"]),
  );
  await assert.rejects(
    bisects.start({
      scenarioId: "scenario_test",
      knownGood: "1.0.0",
      knownBad: "3.0.0",
      granularity: "release",
      maxSteps: 3,
    }),
    (error: unknown) =>
      error instanceof TriageError &&
      error.code === "INVALID_BISECT_ENDPOINTS" &&
      error.details?.knownGood !== undefined &&
      error.details.knownBad !== undefined,
  );
});

test("start rejects failed endpoint executions as inconclusive", async () => {
  const runner = new FakeScenarioRunner(["3.0.0"]);
  const originalRunVersion = runner.runVersion.bind(runner);
  runner.runVersion = async (scenarioId, requestedVersion) => {
    const evidence = await originalRunVersion(scenarioId, requestedVersion);
    if (requestedVersion === "1.0.0") {
      evidence.run.exitReason = "timeout";
    }
    return evidence;
  };
  const bisects = new BisectService(
    new FakeVersionSource(["1.0.0", "2.0.0", "3.0.0"]),
    runner,
  );
  await assert.rejects(
    bisects.start({
      scenarioId: "scenario_test",
      knownGood: "1.0.0",
      knownBad: "3.0.0",
      granularity: "release",
      maxSteps: 3,
    }),
    (error: unknown) =>
      error instanceof TriageError &&
      error.code === "INVALID_BISECT_ENDPOINTS",
  );
});

test("concurrent step calls execute a midpoint only once", async () => {
  let releaseRun: (() => void) | undefined;
  const midpointStarted = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  let continueRun: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    continueRun = resolve;
  });
  const runner = new FakeScenarioRunner(["3.0.0"]);
  const originalRunVersion = runner.runVersion.bind(runner);
  runner.runVersion = async (scenarioId, requestedVersion) => {
    if (requestedVersion === "2.0.0") {
      releaseRun?.();
      await blocked;
    }
    return originalRunVersion(scenarioId, requestedVersion);
  };
  const bisects = new BisectService(
    new FakeVersionSource(["1.0.0", "2.0.0", "3.0.0"]),
    runner,
  );
  const started = (await bisects.start({
    scenarioId: "scenario_test",
    knownGood: "1.0.0",
    knownBad: "3.0.0",
    granularity: "release",
    maxSteps: 3,
  })) as BisectResult;
  const first = bisects.runStep({ bisectId: started.bisectId });
  await midpointStarted;
  await assert.rejects(
    bisects.runStep({ bisectId: started.bisectId }),
    (error: unknown) =>
      error instanceof TriageError && error.code === "BISECT_STEP_RUNNING",
  );
  continueRun?.();
  await first;
  assert.equal(
    runner.calls.filter((version) => version === "2.0.0").length,
    1,
  );
});

test("commit bisection is explicitly unsupported without reading npm metadata", async () => {
  const source = new FakeVersionSource(["1.0.0", "2.0.0", "3.0.0"]);
  const bisects = new BisectService(source, new FakeScenarioRunner(["3.0.0"]));
  await assert.rejects(
    bisects.start({
      scenarioId: "scenario_test",
      knownGood: "1.0.0",
      knownBad: "3.0.0",
      granularity: "commit",
      maxSteps: 3,
    }),
    (error: unknown) =>
      error instanceof TriageError &&
      error.code === "UNSUPPORTED_BISECT_GRANULARITY",
  );
  assert.equal(source.calls, 0);
});
