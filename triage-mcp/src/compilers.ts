import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  lstat,
  readFile,
  readlink,
  readdir,
  realpath,
  stat,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { assertCondition, TriageError } from "./errors.js";
import { createOpaqueId, isOpaqueId } from "./ids.js";
import { safeFetch } from "./security/network.js";
import { runProcess, type ProcessResult } from "./security/process.js";
import type { ResourceLimits, ServerConfig } from "./config.js";
import {
  internalWorkspaceAccess,
  type WorkspaceManager,
} from "./workspaces.js";
import type { DependencyService } from "./dependencies.js";
import { redactText } from "./redaction.js";
import { isPathContained } from "./security/paths.js";

const require = createRequire(import.meta.url);

export interface CompilerIdentity {
  compilerId: string;
  implementation: "tsc" | "tsgo";
  requestedVersion: string;
  resolvedVersion: string;
  integrity: string;
  packageName: "typescript" | "@typescript/native-preview";
}

export interface CompilerRecord extends CompilerIdentity {
  workspaceId: string;
  directory: string;
  installationRoot: string;
  packageRoot: string;
  executable: string;
  executableKind: "node-script" | "native";
  memoryLimitBestEffort: boolean;
}

interface RegistryDocument {
  versions: Record<
    string,
    {
      version: string;
      dist: { integrity?: string; shasum?: string; tarball: string };
      bin?: Record<string, string> | string;
    }
  >;
  "dist-tags": Record<string, string>;
}

export interface TypeScriptVersionCatalog {
  versions: readonly string[];
  distTags: Readonly<Record<string, string>>;
}

const blockedOptionNames = new Set([
  "plugins",
  "plugin",
  "allowNonTsExtensions",
  "watch",
  "watchOptions",
  "extendedDiagnostics",
  "generateTrace",
  "listFiles",
  "listFilesOnly",
  "listEmittedFiles",
]);

const allowedOptionKinds: Record<
  string,
  "boolean" | "string" | "number" | "string-array"
> = {
  allowJs: "boolean",
  allowImportingTsExtensions: "boolean",
  allowSyntheticDefaultImports: "boolean",
  alwaysStrict: "boolean",
  checkJs: "boolean",
  composite: "boolean",
  declaration: "boolean",
  declarationMap: "boolean",
  downlevelIteration: "boolean",
  emitDeclarationOnly: "boolean",
  esModuleInterop: "boolean",
  exactOptionalPropertyTypes: "boolean",
  experimentalDecorators: "boolean",
  forceConsistentCasingInFileNames: "boolean",
  importHelpers: "boolean",
  incremental: "boolean",
  inlineSourceMap: "boolean",
  inlineSources: "boolean",
  isolatedDeclarations: "boolean",
  isolatedModules: "boolean",
  jsx: "string",
  lib: "string-array",
  module: "string",
  moduleDetection: "string",
  moduleResolution: "string",
  newLine: "string",
  noCheck: "boolean",
  noEmit: "boolean",
  noEmitOnError: "boolean",
  noErrorTruncation: "boolean",
  noFallthroughCasesInSwitch: "boolean",
  noImplicitAny: "boolean",
  noImplicitOverride: "boolean",
  noImplicitReturns: "boolean",
  noImplicitThis: "boolean",
  noUncheckedIndexedAccess: "boolean",
  noUnusedLocals: "boolean",
  noUnusedParameters: "boolean",
  preserveConstEnums: "boolean",
  preserveValueImports: "boolean",
  pretty: "boolean",
  removeComments: "boolean",
  resolveJsonModule: "boolean",
  skipDefaultLibCheck: "boolean",
  skipLibCheck: "boolean",
  sourceMap: "boolean",
  strict: "boolean",
  strictBindCallApply: "boolean",
  strictBuiltinIteratorReturn: "boolean",
  strictFunctionTypes: "boolean",
  strictNullChecks: "boolean",
  strictPropertyInitialization: "boolean",
  suppressImplicitAnyIndexErrors: "boolean",
  target: "string",
  useDefineForClassFields: "boolean",
  useUnknownInCatchVariables: "boolean",
  verbatimModuleSyntax: "boolean",
};

const pathOptionNames = new Set([
  "baseUrl",
  "declarationDir",
  "outDir",
  "outFile",
  "rootDir",
  "mapRoot",
  "sourceRoot",
  "tsBuildInfoFile",
]);

const pathArrayOptionNames = new Set(["rootDirs", "typeRoots"]);
const outputPathOptionNames = new Set([
  "declarationDir",
  "outDir",
  "outFile",
  "tsBuildInfoFile",
]);

function validateVersion(value: string): void {
  assertCondition(
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(value),
    "INVALID_COMPILER_VERSION",
    "Compiler version must be an exact semver or a supported mutable tag",
  );
}

function parseConfig(text: string, source: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const result = parseJsonc(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as Record<string, unknown>;
  assertCondition(
    errors.length === 0,
    "UNSAFE_TSCONFIG",
    `${source} is not valid JSONC`,
  );
  return result;
}

function validateContainedConfigPath(path: string, description: string): void {
  assertCondition(
    path.length > 0 &&
      !path.includes("\0") &&
      !path.includes(":") &&
      !path.split(/[\\/]/u).includes("..") &&
      !/^(?:[\\/]|[A-Za-z]:|\\\\)/u.test(path),
    "UNSAFE_TSCONFIG",
    `${description} must stay inside the workspace`,
  );
  const first = path
    .replaceAll("\\", "/")
    .split("/")
    .find((part) => part !== "" && part !== ".");
  assertCondition(
    first?.toLowerCase() !== ".triage",
    "UNSAFE_TSCONFIG",
    `${description} cannot target the workspace internal root`,
  );
}

export async function validateTsconfig(
  workspaces: WorkspaceManager,
  workspaceId: string,
  project: string,
): Promise<string> {
  const projectPath = await workspaces.resolve(workspaceId, project);
  const info = await stat(projectPath);
  const workspaceRoot = workspaces.get(workspaceId).root;
  const configPath = info.isDirectory()
    ? await workspaces.resolve(
        workspaceId,
        relative(workspaceRoot, join(projectPath, "tsconfig.json")),
      )
    : projectPath;
  const config = parseConfig(await readFile(configPath, "utf8"), project);
  assertCondition(
    config.extends === undefined,
    "UNSAFE_TSCONFIG",
    "tsconfig extends is unsupported in V1 because it can read outside the workspace",
  );
  assertCondition(
    config.references === undefined,
    "UNSAFE_TSCONFIG",
    "Project references are unsupported in V1",
  );
  for (const key of ["files", "include", "exclude"] as const) {
    const value = config[key];
    if (value !== undefined) {
      assertCondition(Array.isArray(value), "UNSAFE_TSCONFIG", `${key} must be an array`);
      for (const path of value) {
        assertCondition(typeof path === "string", "UNSAFE_TSCONFIG", `${key} entries must be strings`);
        validateContainedConfigPath(path, `${key} entry`);
      }
    }
  }
  const options =
    config.compilerOptions && typeof config.compilerOptions === "object"
      ? (config.compilerOptions as Record<string, unknown>)
      : {};
  for (const key of blockedOptionNames) {
    assertCondition(
      options[key] === undefined,
      "UNSAFE_TSCONFIG",
      `Compiler option ${key} is not allowed`,
    );
  }
  for (const key of pathOptionNames) {
    if (options[key] !== undefined) {
      assertCondition(
        typeof options[key] === "string",
        "UNSAFE_TSCONFIG",
        `${key} must be a string`,
      );
      validateContainedConfigPath(options[key] as string, key);
      const absolute = await workspaces.resolve(
        workspaceId,
        relative(
          workspaceRoot,
          resolve(dirname(configPath), options[key] as string),
        ),
        { allowMissing: true },
      );
      if (outputPathOptionNames.has(key)) {
        workspaces.assertMutable(workspaceId, absolute);
      }
    }
  }
  for (const key of pathArrayOptionNames) {
    if (options[key] !== undefined) {
      assertCondition(
        Array.isArray(options[key]),
        "UNSAFE_TSCONFIG",
        `${key} must be an array`,
      );
      for (const path of options[key] as unknown[]) {
        assertCondition(
          typeof path === "string",
          "UNSAFE_TSCONFIG",
          `${key} entries must be strings`,
        );
        validateContainedConfigPath(path, `${key} entry`);
        await workspaces.resolve(
          workspaceId,
          relative(workspaceRoot, resolve(dirname(configPath), path)),
          { allowMissing: true },
        );
      }
    }
  }
  const paths = options.paths;
  if (paths !== undefined) {
    assertCondition(
      paths && typeof paths === "object" && !Array.isArray(paths),
      "UNSAFE_TSCONFIG",
      "paths must be an object",
    );
    for (const targets of Object.values(paths as Record<string, unknown>)) {
      assertCondition(Array.isArray(targets), "UNSAFE_TSCONFIG", "paths targets must be arrays");
      for (const target of targets) {
        assertCondition(typeof target === "string", "UNSAFE_TSCONFIG", "paths targets must be strings");
        validateContainedConfigPath(target, "paths target");
        const prefix = target.split(/[*?]/u)[0] || ".";
        await workspaces.resolve(
          workspaceId,
          relative(workspaceRoot, resolve(dirname(configPath), prefix)),
          { allowMissing: true },
        );
      }
    }
  }
  return relative(workspaces.get(workspaceId).root, configPath);
}

function optionArguments(
  options: Record<string, unknown> | undefined,
): string[] {
  if (!options) return [];
  const args: string[] = [];
  for (const [name, value] of Object.entries(options)) {
    assertCondition(
      !blockedOptionNames.has(name) && allowedOptionKinds[name],
      "UNSAFE_COMPILER_OPTION",
      `Compiler option ${name} is not exposed by the structured V1 API`,
    );
    const kind = allowedOptionKinds[name];
    if (kind === "boolean") {
      assertCondition(typeof value === "boolean", "INVALID_COMPILER_OPTION", `${name} must be boolean`);
      args.push(`--${name}`, String(value));
    } else if (kind === "string") {
      assertCondition(
        typeof value === "string" && value.length <= 100 && !/[\r\n\0]/u.test(value),
        "INVALID_COMPILER_OPTION",
        `${name} must be a short string`,
      );
      args.push(`--${name}`, value);
    } else if (kind === "number") {
      assertCondition(
        typeof value === "number" && Number.isFinite(value),
        "INVALID_COMPILER_OPTION",
        `${name} must be a number`,
      );
      args.push(`--${name}`, String(value));
    } else {
      assertCondition(
        Array.isArray(value) &&
          value.length <= 50 &&
          value.every((entry) => typeof entry === "string" && entry.length <= 100),
        "INVALID_COMPILER_OPTION",
        `${name} must be a string array`,
      );
      args.push(`--${name}`, value.join(","));
    }
  }
  return args;
}

function parseDiagnostics(output: string): object[] {
  const diagnostics: object[] = [];
  const pattern =
    /^(?:(.+?)\((\d+),(\d+)\): )?(error|warning) TS(\d+): (.*)$/gmu;
  for (const match of output.matchAll(pattern)) {
    diagnostics.push({
      file: match[1] ?? null,
      line: match[2] ? Number(match[2]) : null,
      character: match[3] ? Number(match[3]) : null,
      category: match[4],
      code: Number(match[5]),
      message: match[6],
    });
  }

  return diagnostics;
}

async function outputSnapshot(
  root: string,
): Promise<Map<string, { bytes: number; sha256: string; modifiedMs: number }>> {
  const snapshot = new Map<
    string,
    { bytes: number; sha256: string; modifiedMs: number }
  >();
  const queue = [root];
  while (queue.length > 0 && snapshot.size < 100_000) {
    const current = queue.pop();
    if (!current) continue;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        entry.name.startsWith(".triage")
      ) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else if (entry.isFile()) {
        const info = await lstat(full);
        const content = await readFile(full);
        snapshot.set(relative(root, full).replaceAll("\\", "/"), {
          bytes: info.size,
          sha256: createHash("sha256").update(content).digest("hex"),
          modifiedMs: info.mtimeMs,
        });
      }
    }
  }
  return snapshot;
}

async function installationSnapshot(root: string): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  const queue = [root];
  while (queue.length > 0 && snapshot.size < 100_000) {
    const current = queue.pop();
    if (!current) continue;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const path = relative(root, full).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        snapshot.set(`${path}/`, "directory");
        queue.push(full);
      } else if (entry.isSymbolicLink()) {
        snapshot.set(path, `symlink:${await readlink(full)}`);
      } else if (entry.isFile()) {
        snapshot.set(
          path,
          createHash("sha256").update(await readFile(full)).digest("hex"),
        );
      }
    }
  }
  assertCondition(
    snapshot.size < 100_000,
    "COMPILER_INSTALLATION_TOO_LARGE",
    "Compiler installation exceeded the inspection limit",
  );
  return snapshot;
}

function snapshotsEqual(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [path, value] of left) {
    if (right.get(path) !== value) return false;
  }
  return true;
}

export class CompilerService {
  readonly #config: ServerConfig;
  readonly #workspaces: WorkspaceManager;
  readonly #dependencies: DependencyService;
  readonly #compilers = new Map<string, CompilerRecord>();

  constructor(
    config: ServerConfig,
    workspaces: WorkspaceManager,
    dependencies: DependencyService,
  ) {
    this.#config = config;
    this.#workspaces = workspaces;
    this.#dependencies = dependencies;
  }

  get(id: string): CompilerRecord {
    assertCondition(
      isOpaqueId(id, "compiler"),
      "INVALID_COMPILER_ID",
      "Compiler ID is malformed",
    );
    const compiler = this.#compilers.get(id);
    assertCondition(compiler, "COMPILER_NOT_FOUND", "Compiler does not exist");
    return compiler;
  }

  async #registry(packageName: string): Promise<RegistryDocument> {
    const result = await safeFetch(
      `${this.#config.registryUrl}${encodeURIComponent(packageName)}`,
      {
        expectedType: "text",
        maxBytes: 20 * 1024 * 1024,
        absoluteMaxBytes: Math.max(this.#config.maximumFetchBytes, 20 * 1024 * 1024),
        timeoutMs: this.#config.fetchTimeoutMs,
      },
    );
    return JSON.parse(Buffer.from(result.bytes).toString("utf8")) as RegistryDocument;
  }

  async getTypeScriptVersionCatalog(): Promise<TypeScriptVersionCatalog> {
    const metadata = await this.#registry("typescript");
    return Object.freeze({
      versions: Object.freeze(Object.keys(metadata.versions)),
      distTags: Object.freeze({ ...metadata["dist-tags"] }),
    });
  }

  async acquire(input: {
    workspaceId: string;
    compiler:
      | { kind: "typescript"; version: string }
      | { kind: "typescript-nightly"; date: string }
      | { kind: "tsgo"; version: string }
      | { kind: "typescript-commit"; sha: string };
  }): Promise<CompilerIdentity> {
    if (input.compiler.kind === "typescript-commit") {
      throw new TriageError(
        "UNSUPPORTED_COMPILER_KIND",
        "Source-commit compiler builds are outside the secure V1 acquisition boundary",
      );
    }
    const packageName =
      input.compiler.kind === "tsgo"
        ? "@typescript/native-preview"
        : "typescript";
    const metadata = await this.#registry(packageName);
    const requestedVersion =
      input.compiler.kind === "typescript-nightly"
        ? input.compiler.date
        : input.compiler.version;
    let resolvedVersion: string;
    if (input.compiler.kind === "typescript-nightly") {
      assertCondition(
        /^\d{4}-\d{2}-\d{2}$/u.test(input.compiler.date),
        "INVALID_NIGHTLY_DATE",
        "Nightly date must be YYYY-MM-DD",
      );
      const date = input.compiler.date.replaceAll("-", "");
      const matches = Object.keys(metadata.versions)
        .filter((version) => version.includes(`dev.${date}`))
        .sort();
      assertCondition(
        matches.length > 0,
        "COMPILER_VERSION_NOT_FOUND",
        `No TypeScript nightly was published for ${input.compiler.date}`,
      );
      resolvedVersion = matches.at(-1) as string;
    } else {
      const request = input.compiler.version;
      resolvedVersion = metadata["dist-tags"][request] ?? request;
      validateVersion(resolvedVersion);
      assertCondition(
        metadata.versions[resolvedVersion],
        "COMPILER_VERSION_NOT_FOUND",
        `Compiler version ${request} was not found`,
      );
    }
    const versionMetadata = metadata.versions[resolvedVersion];
    assertCondition(
      versionMetadata,
      "COMPILER_VERSION_NOT_FOUND",
      "Resolved compiler metadata was missing",
    );
    const compilerId = createOpaqueId("compiler");
    const existing = [...this.#compilers.values()].find(
      (record) =>
        record.workspaceId === input.workspaceId &&
        record.packageName === packageName &&
        record.resolvedVersion === resolvedVersion,
    );
    if (existing) {
      const identity: CompilerIdentity = {
        compilerId,
        implementation: existing.implementation,
        requestedVersion,
        resolvedVersion,
        integrity: existing.integrity,
        packageName,
      };
      this.#compilers.set(compilerId, {
        ...existing,
        ...identity,
      });
      return identity;
    }
    const directory = `.triage/compilers/${compilerId}`;
    await this.#workspaces.removeInternal(
      input.workspaceId,
      directory,
      internalWorkspaceAccess,
    );
    try {
      await this.#workspaces.writeInternalFile(
        input.workspaceId,
        `${directory}/package.json`,
        `${JSON.stringify({
          private: true,
          dependencies: { [packageName]: resolvedVersion },
        }, null, 2)}\n`,
        internalWorkspaceAccess,
      );
      await this.#dependencies.installInternal(
        {
          workspaceId: input.workspaceId,
          directory,
          packageManager: "npm",
          mode: "declared",
          includeOptionalDependencies: true,
        },
        internalWorkspaceAccess,
      );
    } catch (error) {
      await this.#workspaces.removeInternal(
        input.workspaceId,
        directory,
        internalWorkspaceAccess,
      );
      throw error;
    }
    const packageRoot = await this.#workspaces.resolveInternal(
      input.workspaceId,
      `${directory}/node_modules/${packageName}`,
      internalWorkspaceAccess,
    );
    const installationRoot = await this.#workspaces.resolveInternal(
      input.workspaceId,
      `${directory}/node_modules`,
      internalWorkspaceAccess,
    );
    const packageJson = JSON.parse(
      await readFile(join(packageRoot, "package.json"), "utf8"),
    ) as { bin?: Record<string, string> | string; version: string };
    const bin =
      typeof packageJson.bin === "string"
        ? packageJson.bin
        : packageJson.bin?.[
            input.compiler.kind === "tsgo" ? "tsgo" : "tsc"
          ];
    assertCondition(bin, "INVALID_COMPILER_PACKAGE", "Compiler package did not declare its binary");
    let executable = join(packageRoot, bin);
    const launcher = await readFile(executable, "utf8").catch(() => "");
    const executableKind: CompilerRecord["executableKind"] =
      launcher.startsWith("#!") && launcher.includes("node")
        ? "node-script"
        : "native";
    const memoryLimitBestEffort =
      executableKind === "node-script" &&
      input.compiler.kind !== "tsgo" &&
      Number(resolvedVersion.split(".")[0]) < 7;
    const identity: CompilerIdentity = {
      compilerId,
      implementation: input.compiler.kind === "tsgo" ? "tsgo" : "tsc",
      requestedVersion,
      resolvedVersion: packageJson.version,
      integrity:
        versionMetadata.dist.integrity ??
        `sha1-${versionMetadata.dist.shasum ?? "unavailable"}`,
      packageName,
    };
    this.#compilers.set(compilerId, {
      ...identity,
      workspaceId: input.workspaceId,
      directory,
      installationRoot,
      packageRoot,
      executable,
      executableKind,
      memoryLimitBestEffort,
    });
    return identity;
  }

  async #runCompilerProcess(
    compiler: CompilerRecord,
    workspaceRoot: string,
    args: string[],
    limits: ResourceLimits,
    phase: "preflight" | "compile",
  ): Promise<ProcessResult> {
    const processHome = await this.#workspaces.prepareInternalDirectory(
      compiler.workspaceId,
      `.triage/runtime/${compiler.compilerId}/${phase}-home`,
      internalWorkspaceAccess,
      true,
    );
    const processTemp = await this.#workspaces.prepareInternalDirectory(
      compiler.workspaceId,
      `.triage/runtime/${compiler.compilerId}/${phase}-temp`,
      internalWorkspaceAccess,
      true,
    );
    const processArgs =
      compiler.executableKind === "node-script"
        ? [compiler.executable, ...args]
        : args;
    return runProcess({
      executable:
        compiler.executableKind === "node-script"
          ? process.execPath
          : compiler.executable,
      args: processArgs,
      cwd: workspaceRoot,
      timeoutMs: limits.wallTimeSeconds * 1_000,
      outputLimitBytes:
        phase === "preflight"
          ? Math.max(limits.outputKb * 1024, 10 * 1024 * 1024)
          : limits.outputKb * 1024,
      env: {
        HOME: processHome,
        USERPROFILE: processHome,
        TEMP: processTemp,
        TMP: processTemp,
        TMPDIR: processTemp,
        APPDATA: processHome,
        LOCALAPPDATA: processHome,
        NODE_OPTIONS: `--max-old-space-size=${Math.max(128, limits.memoryMb)}`,
      },
    });
  }

  async #preflightSources(
    compiler: CompilerRecord,
    workspaceRoot: string,
    args: string[],
    limits: ResourceLimits,
  ): Promise<void> {
    const [major = 0, minor = 0] = compiler.resolvedVersion
      .split(".")
      .map(Number);
    const atLeast = (requiredMajor: number, requiredMinor: number): boolean =>
      major > requiredMajor ||
      (major === requiredMajor && minor >= requiredMinor);
    const preflightArgs = [
      ...args,
      "--noEmit",
      "true",
      "--declaration",
      "false",
      "--sourceMap",
      "false",
      "--inlineSourceMap",
      "false",
      ...(atLeast(2, 8) ? ["--emitDeclarationOnly", "false"] : []),
      ...(atLeast(2, 9) ? ["--declarationMap", "false"] : []),
      ...(atLeast(3, 4)
        ? ["--incremental", "false"]
        : []),
      ...(major >= 3 ? ["--composite", "false"] : []),
      "--listFilesOnly",
    ];
    const result = await this.#runCompilerProcess(
      compiler,
      workspaceRoot,
      preflightArgs,
      limits,
      "preflight",
    );
    assertCondition(
      result.exitReason === "completed" &&
        result.exitCode === 0 &&
        !result.stdoutTruncated &&
        !result.stderrTruncated,
      "COMPILER_PREFLIGHT_FAILED",
      "Compiler source preflight could not be completed safely",
    );
    const workspaceReal = await realpath(workspaceRoot);
    const compilerReal = await realpath(compiler.installationRoot);
    const internalRoot = join(workspaceReal, ".triage");
    const listed = result.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    assertCondition(
      listed.length > 0,
      "COMPILER_PREFLIGHT_FAILED",
      "Compiler source preflight returned no resolved source files",
    );
    for (const listedPath of listed) {
      let resolvedSource: string;
      try {
        const candidate = isAbsolute(listedPath)
          ? listedPath
          : resolve(workspaceReal, listedPath);
        resolvedSource = await realpath(candidate);
        assertCondition(
          (await stat(resolvedSource)).isFile(),
          "UNSAFE_COMPILER_SOURCE",
          "Compiler source preflight resolved a non-file input",
        );
      } catch {
        throw new TriageError(
          "COMPILER_PREFLIGHT_FAILED",
          "Compiler source preflight returned an unrecognized path",
        );
      }
      const inCompiler = isPathContained(compilerReal, resolvedSource);
      const inWorkspace = isPathContained(workspaceReal, resolvedSource);
      assertCondition(
        inCompiler ||
          (inWorkspace && !isPathContained(internalRoot, resolvedSource)),
        "UNSAFE_COMPILER_SOURCE",
        "Compiler resolution reached a source outside the allowed workspace roots",
      );
    }
  }

  async #discardModifiedCompiler(compiler: CompilerRecord): Promise<void> {
    await this.#workspaces.removeInternal(
      compiler.workspaceId,
      compiler.directory,
      internalWorkspaceAccess,
    );
    for (const [compilerId, record] of this.#compilers) {
      if (record.installationRoot === compiler.installationRoot) {
        this.#compilers.delete(compilerId);
      }
    }
  }

  async run(input: {
    workspaceId: string;
    compilerId: string;
    project?: string;
    files?: string[];
    options?: Record<string, unknown>;
    limits?: Partial<ResourceLimits>;
  }): Promise<object> {
    const compiler = this.get(input.compilerId);
    assertCondition(
      compiler.workspaceId === input.workspaceId,
      "COMPILER_WORKSPACE_MISMATCH",
      "Compiler belongs to a different workspace",
    );
    assertCondition(
      Boolean(input.project) !== Boolean(input.files?.length),
      "INVALID_COMPILER_INPUT",
      "Specify exactly one project or a non-empty files list",
    );
    const workspace = this.#workspaces.get(input.workspaceId);
    const args: string[] = [];
    if (input.project) {
      const project = await validateTsconfig(
        this.#workspaces,
        input.workspaceId,
        input.project,
      );
      args.push("--project", project);
    } else {
      if (
        compiler.implementation === "tsgo" ||
        Number(compiler.resolvedVersion.split(".")[0]) >= 7
      ) {
        args.push("--ignoreConfig");
      }
      assertCondition(
        (input.files?.length ?? 0) <= 1_000,
        "TOO_MANY_FILES",
        "At most 1,000 files can be compiled",
      );
      for (const file of input.files ?? []) {
        const absolute = await this.#workspaces.resolve(input.workspaceId, file);
        const info = await stat(absolute);
        assertCondition(info.isFile(), "INVALID_COMPILER_INPUT", `${file} is not a file`);
        const relativeFile = relative(workspace.root, absolute).replaceAll("\\", "/");
        args.push(`./${relativeFile}`);
      }
    }
    args.push(...optionArguments(input.options));
    const limits = { ...this.#config.defaultLimits, ...input.limits };
    assertCondition(
      limits.wallTimeSeconds > 0 && limits.wallTimeSeconds <= 3_600,
      "INVALID_RESOURCE_LIMIT",
      "Wall time must be between 1 and 3,600 seconds",
    );
    assertCondition(
      limits.outputKb > 0 && limits.outputKb <= 10 * 1024,
      "INVALID_RESOURCE_LIMIT",
      "Output limit must be between 1 KiB and 10 MiB",
    );
    assertCondition(
      limits.memoryMb >= 128 && limits.memoryMb <= 32_768,
      "INVALID_RESOURCE_LIMIT",
      "Memory limit must be between 128 MiB and 32 GiB",
    );
    await this.#preflightSources(compiler, workspace.root, args, limits);
    const installationBefore = await installationSnapshot(
      compiler.installationRoot,
    );
    const before = await outputSnapshot(workspace.root);
    const result = await this.#runCompilerProcess(
      compiler,
      workspace.root,
      args,
      limits,
      "compile",
    );
    let installationChanged = false;
    try {
      installationChanged = !snapshotsEqual(
        installationBefore,
        await installationSnapshot(compiler.installationRoot),
      );
    } catch {
      installationChanged = true;
    }
    if (installationChanged) {
      await this.#discardModifiedCompiler(compiler);
      throw new TriageError(
        "COMPILER_INSTALLATION_MODIFIED",
        "Compiler execution modified its protected installation; the installation was discarded",
      );
    }
    const after = await outputSnapshot(workspace.root);
    const emittedFiles = [...after]
      .filter(([path, metadata]) => before.get(path)?.sha256 !== metadata.sha256)
      .map(([path, metadata]) => ({ path, ...metadata }));
    return this.#formatResult(compiler, result, args, limits, emittedFiles);
  }

  #formatResult(
    compiler: CompilerRecord,
    result: ProcessResult,
    args: string[],
    limits: ResourceLimits,
    emittedFiles: Array<{
      path: string;
      bytes: number;
      sha256: string;
      modifiedMs: number;
    }>,
  ): object {
    const redactions = [
      this.#workspaces.get(compiler.workspaceId).root,
      process.cwd(),
    ];
    const stdout = redactText(result.stdout, redactions);
    const stderr = redactText(result.stderr, redactions);
    return {
      compiler: {
        compilerId: compiler.compilerId,
        implementation: compiler.implementation,
        requestedVersion: compiler.requestedVersion,
        resolvedVersion: compiler.resolvedVersion,
        integrity: compiler.integrity,
      },
      exitCode: result.exitCode,
      exitReason: result.exitReason,
      signal: result.signal,
      diagnostics: parseDiagnostics(`${stdout}\n${stderr}`),
      emittedFiles,
      stdout,
      stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      durationMs: result.durationMs,
      effectiveArguments: args,
      resourceLimits: {
        wallTimeSeconds: limits.wallTimeSeconds,
        outputKb: limits.outputKb,
        memoryMb: limits.memoryMb,
        enforcement: {
          wallTime: "enforced by killing the process tree",
          output: "enforced by truncation and process-tree termination",
          memory:
            compiler.memoryLimitBestEffort
              ? "best effort via Node old-space limit"
              : "not enforced by the local V1 runtime",
          cpu: "not enforced by the local V1 runtime",
          processCount: "not enforced by the local V1 runtime",
          network:
            "credentials and proxy variables are stripped; OS-level network isolation is not available",
        },
      },
    };
  }
}

export const compilerValidation = {
  optionArguments,
  validateContainedConfigPath,
};
