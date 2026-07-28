import { assertCondition, TriageError } from "./errors.js";
import { createOpaqueId, isOpaqueId } from "./ids.js";
import type { WorkspaceManager } from "./workspaces.js";
import type { CompilerIdentity, CompilerService } from "./compilers.js";

export interface ScenarioExpectation {
  exitCode?: number;
  diagnosticCodes?: number[];
  stdoutIncludes?: string[];
  stderrIncludes?: string[];
}

interface Scenario {
  scenarioId: string;
  workspaceId: string;
  operation: "compile";
  request: {
    project?: string;
    files?: string[];
    options?: Record<string, unknown>;
  };
  expectation: ScenarioExpectation;
  createdAt: string;
}

export interface ScenarioRunResult {
  exitCode: number | null;
  diagnostics: Array<{ code?: number }>;
  stdout: string;
  stderr: string;
  exitReason: string;
  [key: string]: unknown;
}

export interface ScenarioVersionRunEvidence {
  requestedVersion: string;
  compiler: CompilerIdentity;
  expectation: {
    matched: boolean;
    evidence: string[];
  };
  run: ScenarioRunResult;
}

function evaluateExpectation(
  result: {
    exitCode?: number | null;
    diagnostics?: Array<{ code?: number }>;
    stdout?: string;
    stderr?: string;
    exitReason?: string;
  },
  expectation: ScenarioExpectation,
): { matched: boolean; evidence: string[] } {
  const evidence: string[] = [];
  let matched = result.exitReason === "completed";
  if (expectation.exitCode !== undefined) {
    const passed = result.exitCode === expectation.exitCode;
    matched &&= passed;
    evidence.push(
      `exitCode ${String(result.exitCode)} ${passed ? "matched" : "did not match"} ${expectation.exitCode}`,
    );
  }
  const codes = new Set(
    (result.diagnostics ?? []).flatMap((diagnostic) =>
      diagnostic.code === undefined ? [] : [diagnostic.code],
    ),
  );
  for (const code of expectation.diagnosticCodes ?? []) {
    const passed = codes.has(code);
    matched &&= passed;
    evidence.push(`diagnostic TS${code} ${passed ? "present" : "absent"}`);
  }
  for (const text of expectation.stdoutIncludes ?? []) {
    const passed = result.stdout?.includes(text) ?? false;
    matched &&= passed;
    evidence.push(`stdout ${passed ? "contained" : "did not contain"} requested text`);
  }
  for (const text of expectation.stderrIncludes ?? []) {
    const passed = result.stderr?.includes(text) ?? false;
    matched &&= passed;
    evidence.push(`stderr ${passed ? "contained" : "did not contain"} requested text`);
  }
  return { matched, evidence };
}

export class ScenarioService {
  readonly #workspaces: WorkspaceManager;
  readonly #compilers: CompilerService;
  readonly #scenarios = new Map<string, Scenario>();

  constructor(workspaces: WorkspaceManager, compilers: CompilerService) {
    this.#workspaces = workspaces;
    this.#compilers = compilers;
  }

  create(input: {
    workspaceId: string;
    operation: "compile" | "build" | "lsp";
    request: {
      project?: string;
      files?: string[];
      options?: Record<string, unknown>;
    };
    expectation: ScenarioExpectation;
  }): object {
    this.#workspaces.get(input.workspaceId);
    if (input.operation !== "compile") {
      throw new TriageError(
        "UNSUPPORTED_SCENARIO_OPERATION",
        "V1 comparison scenarios support compile operations only",
      );
    }
    assertCondition(
      Boolean(input.request.project) !== Boolean(input.request.files?.length),
      "INVALID_SCENARIO",
      "Compile scenario must specify exactly one project or files list",
    );
    assertCondition(
      Object.keys(input.expectation).length > 0,
      "INVALID_SCENARIO",
      "Scenario expectation cannot be empty",
    );
    const scenarioId = createOpaqueId("scenario");
    const scenario: Scenario = {
      scenarioId,
      workspaceId: input.workspaceId,
      operation: "compile",
      request: input.request,
      expectation: input.expectation,
      createdAt: new Date().toISOString(),
    };
    this.#scenarios.set(scenarioId, scenario);
    return scenario;
  }

  get(scenarioId: string): Scenario {
    assertCondition(
      isOpaqueId(scenarioId, "scenario"),
      "INVALID_SCENARIO_ID",
      "Scenario ID is malformed",
    );
    const scenario = this.#scenarios.get(scenarioId);
    assertCondition(scenario, "SCENARIO_NOT_FOUND", "Scenario does not exist");
    return scenario;
  }

  async compare(input: {
    scenarioId: string;
    versions: string[];
  }): Promise<object> {
    const scenario = this.get(input.scenarioId);
    assertCondition(
      input.versions.length > 0 && input.versions.length <= 20,
      "INVALID_VERSION_COMPARISON",
      "Compare between one and twenty versions",
    );
    const results: ScenarioVersionRunEvidence[] = [];
    for (const requested of input.versions) {
      results.push(await this.runVersion(input.scenarioId, requested));
    }
    return {
      scenarioId: scenario.scenarioId,
      expectation: scenario.expectation,
      results,
    };
  }

  async runVersion(
    scenarioId: string,
    requestedVersion: string,
  ): Promise<ScenarioVersionRunEvidence> {
    const scenario = this.get(scenarioId);
    const compiler = requestedVersion.startsWith("nightly:")
      ? {
          kind: "typescript-nightly" as const,
          date: requestedVersion.slice("nightly:".length),
        }
      : { kind: "typescript" as const, version: requestedVersion };
    const identity = await this.#compilers.acquire({
      workspaceId: scenario.workspaceId,
      compiler,
    });
    const run = (await this.#compilers.run({
      workspaceId: scenario.workspaceId,
      compilerId: identity.compilerId,
      ...scenario.request,
    })) as ScenarioRunResult;
    return {
      requestedVersion,
      compiler: identity,
      expectation: evaluateExpectation(run, scenario.expectation),
      run,
    };
  }

  async export(input: {
    scenarioId: string;
    files: string[];
  }): Promise<object> {
    const scenario = this.get(input.scenarioId);
    const artifact = await this.#workspaces.exportFiles(
      scenario.workspaceId,
      input.files,
    );
    return {
      scenarioId: scenario.scenarioId,
      ...artifact,
      evidence: {
        operation: scenario.operation,
        request: scenario.request,
        expectation: scenario.expectation,
      },
    };
  }
}
