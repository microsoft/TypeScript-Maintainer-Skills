import { createRequire } from "node:module";
import {
  mkdir,
  lstat,
  rename,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import npa from "npm-package-arg";
import { randomUUID } from "node:crypto";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { assertCondition, TriageError } from "./errors.js";
import { runProcess } from "./security/process.js";
import { assertPublicDns } from "./security/network.js";
import { assertSymlinksContained } from "./security/paths.js";
import type { ServerConfig } from "./config.js";
import {
  internalWorkspaceAccess,
  type InternalWorkspaceAccess,
  type WorkspaceManager,
} from "./workspaces.js";

const require = createRequire(import.meta.url);

type DependencyMap = Record<string, string>;

interface PackageJson {
  scripts?: DependencyMap;
  dependencies?: DependencyMap;
  devDependencies?: DependencyMap;
  optionalDependencies?: DependencyMap;
  peerDependencies?: DependencyMap;
  workspaces?: unknown;
}

const allowedRegistryHosts = new Set(["registry.npmjs.org"]);

function readJsonc<T>(text: string, source: string): T {
  const errors: ParseError[] = [];
  const value = parseJsonc(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as T;
  assertCondition(
    errors.length === 0,
    "INVALID_PACKAGE_METADATA",
    `${source} is not valid JSON`,
  );
  return value;
}

export function validateDependencySpec(name: string, spec: string): void {
  assertCondition(
    /^[a-z0-9@][a-z0-9@/._-]{0,213}$/iu.test(name) &&
      !name.includes("\\") &&
      !name.includes(".."),
    "UNSAFE_DEPENDENCY",
    `Dependency name is unsafe: ${name}`,
  );
  let parsed: ReturnType<typeof npa>;
  try {
    parsed = npa.resolve(name, spec);
  } catch {
    throw new TriageError(
      "UNSAFE_DEPENDENCY",
      `Dependency specification could not be parsed: ${name}@${spec}`,
    );
  }
  assertCondition(
    parsed.registry &&
      ["version", "range", "tag"].includes(parsed.type) &&
      !spec.startsWith("-"),
    "UNSAFE_DEPENDENCY",
    `Only npm-registry versions, ranges, and tags are allowed: ${name}@${spec}`,
  );
}

function allDeclaredDependencies(
  packageJson: PackageJson,
): Array<[string, string]> {
  const maps = [
    packageJson.dependencies,
    packageJson.devDependencies,
    packageJson.peerDependencies,
    packageJson.optionalDependencies,
  ];
  return maps.flatMap((map) => (map ? Object.entries(map) : []));
}

function validateResolvedUrl(resolved: string, source: string): void {
  let url: URL;
  try {
    url = new URL(resolved);
  } catch {
    throw new TriageError(
      "UNSAFE_LOCKFILE_SOURCE",
      `${source} contains a non-registry resolved source`,
    );
  }
  assertCondition(
    url.protocol === "https:" &&
      allowedRegistryHosts.has(url.hostname.toLowerCase()) &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      url.pathname.includes("/-/") &&
      url.pathname.endsWith(".tgz") &&
      !url.pathname.includes("\\"),
    "UNSAFE_LOCKFILE_SOURCE",
    `${source} resolved source is not an exact npm registry tarball URL`,
  );
}

function validateDependencyMap(value: unknown): void {
  assertCondition(
    value && typeof value === "object" && !Array.isArray(value),
    "INVALID_LOCKFILE",
    "package-lock.json contains an invalid dependency map",
  );
  for (const [name, spec] of Object.entries(value as Record<string, unknown>)) {
    assertCondition(
      typeof spec === "string",
      "UNSAFE_LOCKFILE_SOURCE",
      "package-lock.json contains a non-string dependency specification",
    );
    validateDependencySpec(name, spec);
  }
}

function validatePackageLock(text: string): void {
  const lock = readJsonc<Record<string, unknown>>(text, "package-lock.json");
  const walk = (
    value: unknown,
    key: string | undefined,
    packageName: string | undefined,
  ): void => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    assertCondition(
      record.link !== true,
      "UNSAFE_LOCKFILE_SOURCE",
      "package-lock.json contains a link entry",
    );
    if (record.resolved !== undefined) {
      assertCondition(
        typeof record.resolved === "string",
        "INVALID_LOCKFILE",
        "package-lock.json contains an invalid resolved source",
      );
      validateResolvedUrl(record.resolved, "package-lock.json");
    }
    if (
      packageName &&
      typeof record.version === "string" &&
      !record.resolved
    ) {
      validateDependencySpec(packageName, record.version);
    }
    for (const [childKey, child] of Object.entries(record)) {
      if (
        [
          "optionalDependencies",
          "peerDependencies",
          "devDependencies",
        ].includes(childKey)
      ) {
        validateDependencyMap(child);
        continue;
      }
      if (childKey === "requires") {
        if (typeof child === "boolean") continue;
        validateDependencyMap(child);
        continue;
      }
      if (childKey === "dependencies") {
        if (
          child &&
          typeof child === "object" &&
          !Array.isArray(child) &&
          Object.values(child).every((item) => typeof item === "string")
        ) {
          validateDependencyMap(child);
        } else if (child && typeof child === "object" && !Array.isArray(child)) {
          for (const [name, entry] of Object.entries(
            child as Record<string, unknown>,
          )) {
            walk(entry, childKey, name);
          }
        } else {
          throw new TriageError(
            "INVALID_LOCKFILE",
            "package-lock.json contains invalid dependencies",
          );
        }
        continue;
      }
      if (childKey === "packages") {
        assertCondition(
          child && typeof child === "object" && !Array.isArray(child),
          "INVALID_LOCKFILE",
          "package-lock.json contains invalid packages",
        );
        for (const [path, entry] of Object.entries(
          child as Record<string, unknown>,
        )) {
          const name = path
            .replace(/^.*node_modules[\\/]/u, "")
            .replaceAll("\\", "/");
          walk(entry, childKey, name || undefined);
        }
        continue;
      }
      if (child && typeof child === "object") {
        walk(child, childKey, packageName);
      }
    }
  };
  walk(lock, undefined, undefined);
}

function npmIntegrityRecords(text: string): object[] {
  const lock = readJsonc<{
    packages?: Record<
      string,
      {
        name?: string;
        version?: string;
        resolved?: string;
        integrity?: string;
      }
    >;
  }>(text, "package-lock.json");
  return Object.entries(lock.packages ?? {}).flatMap(([path, entry]) =>
    entry.version
      ? [
          {
            path,
            name:
              entry.name ??
              path.replace(/^.*node_modules[\\/]/u, "").replaceAll("\\", "/"),
            version: entry.version,
            resolved: entry.resolved ?? null,
            integrity: entry.integrity ?? null,
          },
        ]
      : [],
  );
}

function validateYarnLock(text: string): void {
  let rootWorkspaceLocator: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const withoutAllowedLocators = trimmed
      .replaceAll("@npm:", "")
      .replaceAll("@workspace:.", "");
    if (
      /(?:git|github|file|link|portal|patch|exec|https?|ssh):/iu.test(trimmed) ||
      /@[A-Za-z][A-Za-z0-9+.-]*:/u.test(withoutAllowedLocators) ||
      (trimmed.includes("workspace:") &&
        !/^resolution:\s*"[^"]+@workspace:\."$/u.test(trimmed) &&
        !/^"[^"]+@workspace:\.":$/u.test(trimmed))
    ) {
      throw new TriageError(
        "UNSAFE_LOCKFILE_SOURCE",
        "yarn.lock contains a non-registry dependency source",
      );
    }
    if (
      /^\S.*:\s*$/u.test(line) &&
      !line.startsWith("__metadata") &&
      !trimmed.includes("@npm:") &&
      !/@workspace:\.":$/u.test(trimmed)
    ) {
      throw new TriageError(
        "UNSAFE_LOCKFILE_SOURCE",
        "yarn.lock contains a non-npm descriptor",
      );
    }
    if (
      /^\S.*:\s*$/u.test(line) &&
      !line.startsWith("__metadata") &&
      trimmed.includes("@workspace:.")
    ) {
      const workspaceDescriptor = /^"?([^",]+@workspace:\.)"?:$/u.exec(
        trimmed,
      )?.[1];
      assertCondition(
        workspaceDescriptor !== undefined && rootWorkspaceLocator === undefined,
        "UNSAFE_LOCKFILE_SOURCE",
        "yarn.lock contains an unexpected workspace locator",
      );
      rootWorkspaceLocator = workspaceDescriptor;
    }
    const resolution = /^resolution:\s*"?(.+?)"?$/u.exec(trimmed);
    if (
      resolution &&
      !resolution[1]?.includes("@npm:") &&
      !resolution[1]?.endsWith("@workspace:.")
    ) {
      throw new TriageError(
        "UNSAFE_LOCKFILE_SOURCE",
        "yarn.lock contains a non-npm locator",
      );
    }
    if (resolution?.[1]?.endsWith("@workspace:.")) {
      assertCondition(
        resolution[1] === rootWorkspaceLocator,
        "UNSAFE_LOCKFILE_SOURCE",
        "yarn.lock contains an unexpected workspace resolution",
      );
    }
    const scalarProtocol = /:\s*"([A-Za-z][A-Za-z0-9+.-]*):/u.exec(trimmed);
    if (scalarProtocol && scalarProtocol[1]?.toLowerCase() !== "npm") {
      throw new TriageError(
        "UNSAFE_LOCKFILE_SOURCE",
        "yarn.lock contains a non-npm protocol",
      );
    }

    const checksum = /^checksum:\s*(.+)$/u.exec(trimmed);
    if (checksum) {
      assertCondition(
        /^[A-Za-z0-9/+=_-]{8,}$/u.test(checksum[1] ?? ""),
        "INVALID_LOCKFILE",
        "yarn.lock contains an invalid checksum",
      );
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

function yarnIntegrityRecords(text: string): object[] {
  const records: object[] = [];
  let descriptor: string | undefined;
  let resolution: string | undefined;
  let checksum: string | undefined;
  const flush = (): void => {
    if (descriptor && resolution) {
      records.push({
        descriptor,
        resolution,
        checksum: checksum ?? null,
      });
    }
    descriptor = undefined;
    resolution = undefined;
    checksum = undefined;
  };
  for (const line of text.split(/\r?\n/u)) {
    if (/^\S.*:\s*$/u.test(line) && !line.startsWith("__metadata")) {
      flush();
      descriptor = line.slice(0, -1).replace(/^"|"$/gu, "");
    } else {
      const resolutionMatch = /^\s+resolution:\s+"?(.+?)"?\s*$/u.exec(line);
      const checksumMatch = /^\s+checksum:\s+"?(.+?)"?\s*$/u.exec(line);
      if (resolutionMatch) resolution = resolutionMatch[1];
      if (checksumMatch) checksum = checksumMatch[1];
    }
  }
  flush();
  return records;
}

async function collectInstalledPackages(
  nodeModules: string,
): Promise<Array<{ name: string; version: string; integrity?: string }>> {
  const packages: Array<{ name: string; version: string }> = [];
  const visited = new Set<string>();
  try {
    await readdir(nodeModules);
  } catch {
    return packages;
  }
  await scanNodeModules(nodeModules);
  return packages.sort((a, b) => a.name.localeCompare(b.name));

  async function scanNodeModules(directory: string): Promise<void> {
    if (visited.has(directory)) return;
    visited.add(directory);
    for (const name of await readdir(directory)) {
      if (name === ".bin" || name.startsWith(".")) continue;
      const path = join(directory, name);
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      if (name.startsWith("@")) {
        for (const scopedName of await readdir(path)) {
          await addPackage(join(path, scopedName));
        }
      } else {
        await addPackage(path);
      }
    }
  }

  async function addPackage(path: string): Promise<void> {
    try {
      const packageJson = JSON.parse(
        await readFile(join(path, "package.json"), "utf8"),
      ) as { name?: string; version?: string };
      if (packageJson.name && packageJson.version) {
        packages.push({ name: packageJson.name, version: packageJson.version });
        const nested = join(path, "node_modules");
        try {
          await scanNodeModules(nested);
        } catch (error) {
          if (
            !(
              error &&
              typeof error === "object" &&
              "code" in error &&
              error.code === "ENOENT"
            )
          ) {
            throw error;
          }
        }
      }
    } catch {
      // Non-package directories are ignored.
    }
  }
}

export class DependencyService {
  readonly #config: ServerConfig;
  readonly #workspaces: WorkspaceManager;

  constructor(config: ServerConfig, workspaces: WorkspaceManager) {
    this.#config = config;
    this.#workspaces = workspaces;
  }

  async #resolve(
    workspaceId: string,
    path: string,
    access?: InternalWorkspaceAccess,
    options?: { allowMissing?: boolean; createParent?: boolean },
  ): Promise<string> {
    return access === internalWorkspaceAccess
      ? this.#workspaces.resolveInternal(workspaceId, path, access, options)
      : this.#workspaces.resolve(workspaceId, path, options);
  }

  async validateDirectory(input: {
    workspaceId: string;
    directory: string;
    packageManager: "npm" | "yarn";
    mode: "frozen" | "declared";
    includeOptionalDependencies?: boolean;
  }): Promise<{
    directory: string;
    packageJson: PackageJson;
    packageJsonPath: string;
  }> {
    return this.#validateDirectory(input);
  }

  async #validateDirectory(
    input: {
      workspaceId: string;
      directory: string;
      packageManager: "npm" | "yarn";
      mode: "frozen" | "declared";
      includeOptionalDependencies?: boolean;
    },
    access?: InternalWorkspaceAccess,
  ): Promise<{
    directory: string;
    packageJson: PackageJson;
    packageJsonPath: string;
  }> {
    const directory = await this.#resolve(
      input.workspaceId,
      input.directory,
      access,
    );
    const workspace = this.#workspaces.get(input.workspaceId);
    const directoryRelative = relative(workspace.root, directory);
    const packageJsonPath = await this.#resolve(
      input.workspaceId,
      join(directoryRelative, "package.json"),
      access,
    );
    const packageJson = readJsonc<PackageJson>(
      await readFile(packageJsonPath, "utf8"),
      "package.json",
    );
    assertCondition(
      !packageJson.workspaces,
      "UNSUPPORTED_WORKSPACES",
      "Workspace/monorepo dependency installation is not supported in V1",
    );
    for (const [name, spec] of allDeclaredDependencies(packageJson)) {
      assertCondition(
        typeof spec === "string",
        "UNSAFE_DEPENDENCY",
        `Dependency specification for ${name} must be a string`,
      );
      validateDependencySpec(name, spec);
    }

    if (input.packageManager === "npm") {
      const lockPath = join(directoryRelative, "package-lock.json");
      try {
        const safeLockPath = await this.#resolve(
          input.workspaceId,
          lockPath,
          access,
        );
        validatePackageLock(await readFile(safeLockPath, "utf8"));
      } catch (error) {
        if (
          input.mode === "frozen" ||
          !(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "ENOENT"
          )
        ) {
          throw error;
        }
      }
    } else {
      const lockPath = join(directoryRelative, "yarn.lock");
      try {
        const safeLockPath = await this.#resolve(
          input.workspaceId,
          lockPath,
          access,
        );
        validateYarnLock(await readFile(safeLockPath, "utf8"));
      } catch (error) {
        if (
          input.mode === "frozen" ||
          !(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "ENOENT"
          )
        ) {
          throw error;
        }
      }
    }
    return { directory, packageJson, packageJsonPath };
  }

  async install(input: {
    workspaceId: string;
    directory: string;
    packageManager: "npm" | "yarn";
    mode: "frozen" | "declared";
    includeOptionalDependencies?: boolean;
  }): Promise<object> {
    return this.#install(input);
  }

  async installInternal(
    input: {
      workspaceId: string;
      directory: string;
      packageManager: "npm" | "yarn";
      mode: "frozen" | "declared";
      includeOptionalDependencies?: boolean;
    },
    access: InternalWorkspaceAccess,
  ): Promise<object> {
    assertCondition(
      access === internalWorkspaceAccess,
      "INTERNAL_ACCESS_REQUIRED",
      "Internal workspace access is required",
    );
    return this.#install(input, access);
  }

  async #install(
    input: {
      workspaceId: string;
      directory: string;
      packageManager: "npm" | "yarn";
      mode: "frozen" | "declared";
      includeOptionalDependencies?: boolean;
    },
    access?: InternalWorkspaceAccess,
  ): Promise<object> {
    const { directory } = await this.#validateDirectory(input, access);
    this.#workspaces.assertMutable(input.workspaceId, directory, access);
    try {
      const existingNodeModules = await this.#resolve(
        input.workspaceId,
        relative(
          this.#workspaces.get(input.workspaceId).root,
          join(directory, "node_modules"),
        ),
        access,
      );
      this.#workspaces.assertMutable(
        input.workspaceId,
        existingNodeModules,
        access,
      );
    } catch (error) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        )
      ) {
        throw error;
      }
    }
    const registry = new URL(this.#config.registryUrl);
    assertCondition(
      registry.protocol === "https:" &&
        registry.hostname === "registry.npmjs.org" &&
        registry.username === "" &&
        registry.password === "",
      "INVALID_REGISTRY_CONFIGURATION",
      "V1 only supports the public npm registry over HTTPS",
    );
    await assertPublicDns(registry.hostname);
    const workspaceRoot = this.#workspaces.get(input.workspaceId).root;
    const lockFileName =
      input.packageManager === "npm" ? "package-lock.json" : "yarn.lock";
    const managedArtifacts = [
      join(directory, "node_modules"),
      join(directory, lockFileName),
      join(directory, ".triage-npm-cache"),
      join(directory, ".triage-yarn-cache"),
      join(directory, ".triage-yarn-global"),
      join(directory, ".triage-yarn-install-state.gz"),
    ];
    const existingArtifacts = new Map<string, boolean>();
    for (const path of managedArtifacts) {
      existingArtifacts.set(path, await pathExists(path));
    }
    if (input.packageManager === "yarn" && input.mode === "declared") {
      const yarnLock = join(directory, "yarn.lock");
      try {
        await lstat(yarnLock);
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          await writeFile(yarnLock, "", { mode: 0o600 });
        } else {
          throw error;
        }
      }
    }
    const operationRoot = join(
      this.#config.dataRoot,
      "runtime",
      randomUUID(),
    );
    const emptyUserConfig = join(operationRoot, "empty-user-config");
    const emptyGlobalConfig = join(operationRoot, "empty-global-config");
    const processHome = join(operationRoot, "home");
    const processTemp = join(operationRoot, "temp");
    await mkdir(operationRoot, { recursive: true, mode: 0o700 });
    await mkdir(processHome, { recursive: true, mode: 0o700 });
    await mkdir(processTemp, { recursive: true, mode: 0o700 });
    await writeFile(emptyUserConfig, "", { mode: 0o600 });
    await writeFile(emptyGlobalConfig, "", { mode: 0o600 });
    const disabledConfigs: Array<{ original: string; disabled: string }> = [];
    let result: Awaited<ReturnType<typeof runProcess>>;
    try {
      let configIndex = 0;
      for (const configName of [".npmrc", ".yarnrc", ".yarnrc.yml"]) {
        const original = join(directory, configName);
        const disabled = join(operationRoot, `disabled-${configIndex++}`);
        try {
          await lstat(original);
          await rename(original, disabled);
          disabledConfigs.push({ original, disabled });
        } catch (error) {
          if (
            !(
              error &&
              typeof error === "object" &&
              "code" in error &&
              error.code === "ENOENT"
            )
          ) {
            throw error;
          }
        }
      }
      const includeOptional = input.includeOptionalDependencies ?? true;
      let executable = process.execPath;
      let args: string[];
      let environment: Record<string, string>;
      let yarnRcFilename: string | undefined;
      const isolatedDirectories = {
        HOME: processHome,
        USERPROFILE: processHome,
        TEMP: processTemp,
        TMP: processTemp,
        TMPDIR: processTemp,
        APPDATA: processHome,
        LOCALAPPDATA: processHome,
      };

      if (input.packageManager === "npm") {
      const npmPackage = require.resolve("npm/package.json");
      const npmCli = join(dirname(npmPackage), "bin", "npm-cli.js");
      args = [
        npmCli,
        input.mode === "frozen" ? "ci" : "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-update-notifier",
        "--package-lock=true",
        "--registry",
        this.#config.registryUrl,
        "--userconfig",
        emptyUserConfig,
        "--globalconfig",
        emptyGlobalConfig,
        "--cache",
        join(directory, ".triage-npm-cache"),
        ...(includeOptional ? ["--include=optional"] : ["--omit=optional"]),
      ];
      environment = {
        ...isolatedDirectories,
        NPM_CONFIG_IGNORE_SCRIPTS: "true",
        NPM_CONFIG_AUDIT: "false",
        NPM_CONFIG_FUND: "false",
        NPM_CONFIG_REGISTRY: this.#config.registryUrl,
        NPM_CONFIG_USERCONFIG: emptyUserConfig,
        NPM_CONFIG_GLOBALCONFIG: emptyGlobalConfig,
      };
      } else {
      const yarnPackage = require.resolve("@yarnpkg/cli-dist/package.json");
      const yarnCli = join(dirname(yarnPackage), "bin", "yarn.js");
      const trustedYarnConfig = join(
        operationRoot,
        `${randomUUID()}.yml`,
      );
      yarnRcFilename = relative(directory, trustedYarnConfig).replaceAll(
        "\\",
        "/",
      );
      assertCondition(
        yarnRcFilename !== "" && !yarnRcFilename.includes(":"),
        "PACKAGE_MANAGER_CONFIGURATION_FAILED",
        "Could not isolate Yarn configuration discovery",
      );
      await writeFile(
        trustedYarnConfig,
        [
          "enableGlobalCache: false",
          "enableScripts: false",
          "enableTelemetry: false",
          `npmRegistryServer: ${JSON.stringify(this.#config.registryUrl)}`,
          "nodeLinker: node-modules",
          `cacheFolder: ${JSON.stringify(join(directory, ".triage-yarn-cache").replaceAll("\\", "/"))}`,
          `globalFolder: ${JSON.stringify(join(directory, ".triage-yarn-global").replaceAll("\\", "/"))}`,
          `installStatePath: ${JSON.stringify(join(directory, ".triage-yarn-install-state.gz").replaceAll("\\", "/"))}`,
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      const trustedReal = await realpath(trustedYarnConfig);
      let current = directory;
      for (;;) {
        const candidate = resolve(current, yarnRcFilename);
        if (current === directory) {
          assertCondition(
            (await realpath(candidate)) === trustedReal,
            "PACKAGE_MANAGER_CONFIGURATION_FAILED",
            "Could not isolate Yarn configuration discovery",
          );
        } else {
          assertCondition(
            !(await pathExists(candidate)),
            "UNSAFE_PACKAGE_MANAGER_CONFIG",
            "An unexpected Yarn configuration file matched the isolated name",
          );
        }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
      args = [
        yarnCli,
        "install",
        ...(input.mode === "frozen" ? ["--immutable"] : ["--no-immutable"]),
        "--mode=skip-build",
      ];
      environment = {
        ...isolatedDirectories,
        YARN_ENABLE_SCRIPTS: "false",
        YARN_ENABLE_GLOBAL_CACHE: "false",
        YARN_ENABLE_TELEMETRY: "false",
        YARN_ENABLE_IMMUTABLE_INSTALLS:
          input.mode === "frozen" ? "true" : "false",
        YARN_NPM_REGISTRY_SERVER: this.#config.registryUrl,
        YARN_NODE_LINKER: "node-modules",
        YARN_RC_FILENAME: yarnRcFilename,
        YARN_CACHE_FOLDER: join(directory, ".triage-yarn-cache"),
        YARN_GLOBAL_FOLDER: join(directory, ".triage-yarn-global"),
        YARN_INSTALL_STATE_PATH: join(
          directory,
          ".triage-yarn-install-state.gz",
        ),
        YARN_IGNORE_PATH: "1",
      };
      }

      result = await runProcess({
        executable,
        args,
        cwd: directory,
        timeoutMs: this.#config.installTimeoutMs,
        outputLimitBytes: this.#config.defaultLimits.outputKb * 1024,
        env: environment,
      });
    } finally {
      let cleanupError: unknown;
      for (const { original, disabled } of disabledConfigs.reverse()) {
        try {
          await rm(original, { recursive: true, force: true });
          await rename(disabled, original);
        } catch (error) {
          cleanupError ??= error;
        }
      }
      try {
        await rm(operationRoot, { recursive: true, force: true });
      } catch (error) {
        cleanupError ??= error;
      }
      if (cleanupError) throw cleanupError;
    }
    const cleanupNewArtifacts = async (): Promise<void> => {
      await Promise.all(
        managedArtifacts
          .filter((path) => !existingArtifacts.get(path))
          .map((path) => rm(path, { recursive: true, force: true })),
      );
    };
    try {
      assertCondition(
        result.exitReason === "completed" && result.exitCode === 0,
        result.exitReason === "timeout" ? "INSTALL_TIMEOUT" : "INSTALL_FAILED",
        `${input.packageManager} dependency installation failed`,
        {
          exitReason: result.exitReason,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        },
      );

      const packages = await collectInstalledPackages(
        join(directory, "node_modules"),
      );
    const lockFileRelative =
      input.packageManager === "npm"
          ? join(relative(workspaceRoot, directory), "package-lock.json")
          : join(relative(workspaceRoot, directory), "yarn.lock");
      const lockFile = await this.#resolve(
      input.workspaceId,
      lockFileRelative,
        access,
    );
      const lockText = await readFile(lockFile, "utf8");
      if (input.packageManager === "npm") validatePackageLock(lockText);
      else validateYarnLock(lockText);
      let nodeModulesRelative: string | undefined;
      try {
        await assertSymlinksContained(join(directory, "node_modules"), workspaceRoot);
        nodeModulesRelative = relative(
          workspaceRoot,
          join(directory, "node_modules"),
        );
      } catch (error) {
        if (
          !(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "ENOENT"
          )
        ) {
          throw error;
        }
      }
      await this.#workspaces.assertWithinQuota(input.workspaceId);
      if (nodeModulesRelative) {
        if (access === internalWorkspaceAccess) {
          await this.#workspaces.markImmutableInternal(
            input.workspaceId,
            nodeModulesRelative,
            access,
          );
        } else {
          await this.#workspaces.markImmutable(
            input.workspaceId,
            nodeModulesRelative,
          );
        }
      }
      return {
        workspaceId: input.workspaceId,
        directory: input.directory,
        packageManager: input.packageManager,
        mode: input.mode,
        packages,
        integrityRecords:
          input.packageManager === "npm"
            ? npmIntegrityRecords(lockText)
            : yarnIntegrityRecords(lockText),
        lockfileSha256: (
          await import("node:crypto")
        ).createHash("sha256").update(lockText).digest("hex"),
        controls: {
          lifecycleScriptsDisabled: true,
          projectConfigIgnored: true,
          registryForced: this.#config.registryUrl,
          unsafeDependencySourcesRejected: true,
          installedTreeMarkedReadOnly: true,
          packageBinariesNotExecuted: true,
          osNetworkIsolation: false,
        },
      };
    } catch (error) {
      await cleanupNewArtifacts();
      throw error;
    }
  }
}

export const dependencyValidation = {
  validatePackageLock,
  validateYarnLock,
};
