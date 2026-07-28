import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertCondition, TriageError } from "./errors.js";
import { assertNoSymlinks } from "./security/paths.js";
import { assertPublicDns } from "./security/network.js";
import { runProcess } from "./security/process.js";
import type { ServerConfig } from "./config.js";
import type { WorkspaceManager } from "./workspaces.js";

function validateRepositoryUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TriageError("INVALID_REPOSITORY_URL", "Repository URL is invalid");
  }
  assertCondition(
    url.protocol === "https:" &&
      url.hostname.toLowerCase() === "github.com" &&
      url.username === "" &&
      url.password === "" &&
      url.port === "" &&
      url.search === "" &&
      url.hash === "",
    "REPOSITORY_NOT_ALLOWED",
    "Only credential-free HTTPS GitHub repositories are allowed",
  );
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(
    url.pathname,
  );
  assertCondition(match, "INVALID_REPOSITORY_URL", "Repository URL must name owner/repository");
  return new URL(`https://github.com/${match[1]}/${match[2]}.git`);
}

function validateRef(ref: string): string {
  assertCondition(
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/u.test(ref) &&
      !ref.includes("..") &&
      !ref.includes("@{") &&
      !ref.endsWith("/") &&
      !ref.includes("//"),
    "INVALID_GIT_REF",
    "Git ref is unsafe",
  );
  return ref;
}

export class RepositoryService {
  readonly #config: ServerConfig;
  readonly #workspaces: WorkspaceManager;

  constructor(config: ServerConfig, workspaces: WorkspaceManager) {
    this.#config = config;
    this.#workspaces = workspaces;
  }

  async clone(input: {
    workspaceId: string;
    url: string;
    ref?: string;
    depth?: number;
  }): Promise<object> {
    const url = validateRepositoryUrl(input.url);
    const publicAddresses = await assertPublicDns(url.hostname);
    const ref = input.ref ? validateRef(input.ref) : undefined;
    const depth = Math.min(Math.max(input.depth ?? 1, 1), 100);
    const workspace = this.#workspaces.get(input.workspaceId);
    const acquisitionRoot = join(this.#config.dataRoot, "acquisition");
    await mkdir(acquisitionRoot, { recursive: true, mode: 0o700 });
    const cloneRoot = await mkdtemp(join(acquisitionRoot, "clone-"));
    const destination = join(cloneRoot, "repository");
    const args = [
      "-c",
      "core.hooksPath=",
      "-c",
      "protocol.file.allow=never",
      "-c",
      "protocol.ext.allow=never",
      "-c",
      "filter.lfs.smudge=git-lfs-invalid",
      "-c",
      "filter.lfs.required=false",
      "-c",
      "http.followRedirects=false",
      "clone",
      "--no-tags",
      "--no-recurse-submodules",
      "--single-branch",
      "--depth",
      String(depth),
      ...(ref ? ["--branch", ref] : []),
      "--",
      url.toString(),
      destination,
    ];
    try {
      const clone = await runProcess({
        executable: "git",
        args,
        cwd: cloneRoot,
        timeoutMs: this.#config.cloneTimeoutMs,
        outputLimitBytes: this.#config.defaultLimits.outputKb * 1024,
        env: {
          HOME: cloneRoot,
          USERPROFILE: cloneRoot,
          TEMP: cloneRoot,
          TMP: cloneRoot,
          TMPDIR: cloneRoot,
          APPDATA: cloneRoot,
          LOCALAPPDATA: cloneRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_LFS_SKIP_SMUDGE: "1",
          GIT_OPTIONAL_LOCKS: "0",
        },
      });
      assertCondition(
        clone.exitCode === 0 && clone.exitReason === "completed",
        clone.exitReason === "timeout" ? "CLONE_TIMEOUT" : "CLONE_FAILED",
        "Git clone failed",
        { stderr: clone.stderr, exitReason: clone.exitReason },
      );
      await assertNoSymlinks(destination);
      const objectCount = await runProcess({
        executable: "git",
        args: [
          "-c",
          "core.hooksPath=",
          "-c",
          "filter.lfs.smudge=git-lfs-invalid",
          "count-objects",
          "-v",
        ],
        cwd: destination,
        timeoutMs: 30_000,
        outputLimitBytes: 128 * 1024,
      });
      assertCondition(
        objectCount.exitCode === 0,
        "GIT_INSPECTION_FAILED",
        "Could not inspect cloned repository",
      );
      const counts = Object.fromEntries(
        objectCount.stdout
          .split(/\r?\n/u)
          .map((line) => line.split(": "))
          .filter((entry): entry is [string, string] => entry.length === 2),
      );
      const totalObjects =
        Number(counts.count ?? 0) + Number(counts["in-pack"] ?? 0);
      assertCondition(
        totalObjects <= this.#config.maximumRepositoryObjects,
        "REPOSITORY_TOO_LARGE",
        "Repository object count exceeded server policy",
        { totalObjects },
      );
      await rm(join(destination, ".git", "hooks"), {
        recursive: true,
        force: true,
      });
      await this.#workspaces.replaceDirectory(
        input.workspaceId,
        destination,
        "repository",
      );
      const gitDirectory = await this.#workspaces.resolve(
        input.workspaceId,
        "repository/.git",
      );
      await rm(join(gitDirectory, "modules"), { recursive: true, force: true });
      const head = await readFile(join(gitDirectory, "HEAD"), "utf8");
      return {
        workspaceId: workspace.id,
        directory: "repository",
        canonicalUrl: url.toString(),
        requestedRef: ref ?? null,
        depth,
        objectCount: totalObjects,
        validatedPublicAddresses: publicAddresses,
        head: head.trim(),
        controls: {
          shell: false,
          hooksDisabled: true,
          submodulesDisabled: true,
          lfsDisabled: true,
          symlinksRejected: true,
          localAndExtTransportsDisabled: true,
        },
      };
    } finally {
      await rm(cloneRoot, { recursive: true, force: true });
    }
  }
}

export const repositoryValidation = {
  validateRepositoryUrl,
  validateRef,
};
