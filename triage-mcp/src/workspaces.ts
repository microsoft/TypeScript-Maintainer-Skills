import {
  chmod,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createOpaqueId, isOpaqueId } from "./ids.js";
import { assertCondition, TriageError } from "./errors.js";
import {
  isPathContained,
  resolveWorkspacePath,
  validateRelativePath,
} from "./security/paths.js";
import type { ResourceLimits } from "./config.js";

export const internalWorkspaceAccess: unique symbol = Symbol(
  "internalWorkspaceAccess",
);
export type InternalWorkspaceAccess = typeof internalWorkspaceAccess;

const reservedRootName = ".triage";

export type WorkspacePurpose =
  | "inline-repro"
  | "repository-repro"
  | "reduction"
  | "bisect";

export interface Workspace {
  id: string;
  purpose: WorkspacePurpose;
  root: string;
  createdAt: string;
  immutableRoots: string[];
}

export interface WorkspaceUsage {
  fileCount: number;
  totalFileBytes: number;
}

export interface FileEntry {
  path: string;
  type: "file" | "directory" | "symlink";
  size?: number;
}

export interface Artifact {
  artifactId: string;
  sha256: string;
  bytes: number;
  files: string[];
}

async function scanUsage(root: string): Promise<WorkspaceUsage> {
  let fileCount = 0;
  let totalFileBytes = 0;
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!current) continue;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(path);
      } else {
        fileCount++;
        const info = await lstat(path);
        totalFileBytes += info.size;
      }
    }
  }
  return { fileCount, totalFileBytes };
}

function isReservedPath(path: string): boolean {
  const first = path
    .replaceAll("\\", "/")
    .split("/")
    .find((part) => part !== "" && part !== ".");
  return first?.toLowerCase() === reservedRootName;
}

async function pathUsage(path: string): Promise<WorkspaceUsage> {
  try {
    const info = await lstat(path);
    if (info.isDirectory()) return scanUsage(path);
    return { fileCount: 1, totalFileBytes: info.size };
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { fileCount: 0, totalFileBytes: 0 };
    }
    throw error;
  }
}

export class WorkspaceManager {
  readonly #workspaceRoot: string;
  readonly #artifactRoot: string;
  readonly #internalRoot: string;
  readonly #limits: ResourceLimits;
  readonly #workspaces = new Map<string, Workspace>();
  readonly #artifacts = new Map<string, Artifact & { root: string }>();

  constructor(dataRoot: string, limits: ResourceLimits) {
    this.#workspaceRoot = join(dataRoot, "workspaces");
    this.#artifactRoot = join(dataRoot, "artifacts");
    this.#internalRoot = join(dataRoot, "internal");
    this.#limits = limits;
  }

  async initialize(): Promise<void> {
    await mkdir(this.#workspaceRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.#artifactRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.#internalRoot, { recursive: true, mode: 0o700 });
  }

  async create(purpose: WorkspacePurpose): Promise<Workspace> {
    const id = createOpaqueId("ws");
    const root = join(this.#workspaceRoot, id);
    await mkdir(root, { recursive: false, mode: 0o700 });
    const workspace: Workspace = {
      id,
      purpose,
      root,
      createdAt: new Date().toISOString(),
      immutableRoots: [],
    };
    this.#workspaces.set(id, workspace);
    return workspace;
  }

  get(id: string): Workspace {
    assertCondition(
      isOpaqueId(id, "ws"),
      "INVALID_WORKSPACE_ID",
      "Workspace ID is malformed",
    );
    const workspace = this.#workspaces.get(id);
    assertCondition(workspace, "WORKSPACE_NOT_FOUND", "Workspace does not exist");
    return workspace;
  }

  async usage(id: string): Promise<WorkspaceUsage> {
    return scanUsage(this.get(id).root);
  }

  assertProjectedUsage(usage: WorkspaceUsage): void {
    assertCondition(
      usage.fileCount <= this.#limits.fileCount,
      "WORKSPACE_FILE_QUOTA",
      "Workspace file-count quota exceeded",
    );
    assertCondition(
      usage.totalFileBytes <= this.#limits.totalFileBytes,
      "WORKSPACE_BYTE_QUOTA",
      "Workspace byte quota exceeded",
    );
  }

  async assertWithinQuota(id: string): Promise<void> {
    this.assertProjectedUsage(await this.usage(id));
  }

  async resolve(
    id: string,
    path: string,
    options?: { allowMissing?: boolean; createParent?: boolean },
  ): Promise<string> {
    validateRelativePath(path);
    assertCondition(
      !isReservedPath(path),
      "RESERVED_WORKSPACE_PATH",
      "The workspace internal root is reserved",
    );
    return resolveWorkspacePath(this.get(id).root, path, options);
  }

  async resolveInternal(
    id: string,
    path: string,
    access: InternalWorkspaceAccess,
    options?: { allowMissing?: boolean; createParent?: boolean },
  ): Promise<string> {
    assertCondition(
      access === internalWorkspaceAccess && isReservedPath(path),
      "INTERNAL_ACCESS_REQUIRED",
      "Internal workspace access is required",
    );
    return resolveWorkspacePath(this.get(id).root, path, options);
  }

  assertMutable(
    id: string,
    absolutePath: string,
    access?: InternalWorkspaceAccess,
  ): void {
    const workspace = this.get(id);
    const path = relative(workspace.root, absolutePath);
    assertCondition(
      !isReservedPath(path) || access === internalWorkspaceAccess,
      "RESERVED_WORKSPACE_PATH",
      "The workspace internal root is reserved",
    );
    for (const immutableRoot of workspace.immutableRoots) {
      if (isPathContained(immutableRoot, absolutePath)) {
        throw new TriageError(
          "IMMUTABLE_PATH",
          "Installed dependency trees are read-only",
        );
      }
    }
  }

  async writeFile(id: string, path: string, content: string): Promise<object> {
    return this.#writeFile(id, path, content);
  }

  async writeInternalFile(
    id: string,
    path: string,
    content: string,
    access: InternalWorkspaceAccess,
  ): Promise<object> {
    assertCondition(
      access === internalWorkspaceAccess,
      "INTERNAL_ACCESS_REQUIRED",
      "Internal workspace access is required",
    );
    return this.#writeFile(id, path, content, access);
  }

  async #writeFile(
    id: string,
    path: string,
    content: string,
    access?: InternalWorkspaceAccess,
  ): Promise<object> {
    const workspace = this.get(id);
    const absolute =
      access === internalWorkspaceAccess
        ? await this.resolveInternal(id, path, access, {
            allowMissing: true,
            createParent: true,
          })
        : await this.resolve(id, path, {
            allowMissing: true,
            createParent: true,
          });
    this.assertMutable(id, absolute, access);
    let previousSize = 0;
    let existed = false;
    try {
      const previous = await stat(absolute);
      assertCondition(previous.isFile(), "INVALID_FILE", "Target is not a regular file");
      previousSize = previous.size;
      existed = true;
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
    const bytes = Buffer.byteLength(content);
    const usage = await scanUsage(workspace.root);
    this.assertProjectedUsage({
      fileCount: usage.fileCount + (existed ? 0 : 1),
      totalFileBytes: usage.totalFileBytes - previousSize + bytes,
    });
    await writeFile(absolute, content, {
      encoding: "utf8",
      mode: 0o600,
      flag: "w",
    });
    return {
      path,
      bytes,
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  }

  async readFile(id: string, path: string, maxBytes = 1024 * 1024): Promise<object> {
    assertCondition(
      maxBytes > 0 && maxBytes <= 10 * 1024 * 1024,
      "INVALID_SIZE_LIMIT",
      "Read maximum must be between 1 byte and 10 MiB",
    );
    const absolute = await this.resolve(id, path);
    const info = await stat(absolute);
    assertCondition(info.isFile(), "INVALID_FILE", "Path is not a regular file");
    assertCondition(
      info.size <= maxBytes,
      "FILE_TOO_LARGE",
      "File exceeds requested maximum",
    );
    const content = await readFile(absolute, "utf8");
    return {
      path,
      content,
      bytes: info.size,
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  }

  async listFiles(id: string, path = "."): Promise<{ entries: FileEntry[] }> {
    const workspace = this.get(id);
    const absolute = await resolveWorkspacePath(workspace.root, path);
    const info = await stat(absolute);
    assertCondition(info.isDirectory(), "INVALID_DIRECTORY", "Path is not a directory");
    const entries: FileEntry[] = [];
    const queue = [absolute];
    while (queue.length > 0 && entries.length < 10_000) {
      const current = queue.pop();
      if (!current) continue;
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        const rel = relative(workspace.root, full).replaceAll("\\", "/");
        if (isReservedPath(rel)) continue;
        if (entry.isSymbolicLink()) {
          entries.push({ path: rel, type: "symlink" });
        } else if (entry.isDirectory()) {
          entries.push({ path: rel, type: "directory" });
          queue.push(full);
        } else {
          entries.push({
            path: rel,
            type: "file",
            size: (await stat(full)).size,
          });
        }
      }
    }
    return { entries };
  }

  async markImmutable(id: string, path: string): Promise<void> {
    return this.#markImmutable(id, path);
  }

  async markImmutableInternal(
    id: string,
    path: string,
    access: InternalWorkspaceAccess,
  ): Promise<void> {
    assertCondition(
      access === internalWorkspaceAccess,
      "INTERNAL_ACCESS_REQUIRED",
      "Internal workspace access is required",
    );
    return this.#markImmutable(id, path, access);
  }

  async #markImmutable(
    id: string,
    path: string,
    access?: InternalWorkspaceAccess,
  ): Promise<void> {
    const workspace = this.get(id);
    const absolute =
      access === internalWorkspaceAccess
        ? await this.resolveInternal(id, path, access)
        : await this.resolve(id, path);
    workspace.immutableRoots.push(absolute);
    if (process.platform !== "win32") {
      const queue = [absolute];
      while (queue.length > 0) {
        const current = queue.pop();
        if (!current) continue;
        const info = await lstat(current);
        await chmod(current, info.isDirectory() ? 0o555 : 0o444).catch(() => undefined);
        if (info.isDirectory()) {
          for (const entry of await readdir(current)) queue.push(join(current, entry));
        }
      }
    }
  }

  async prepareInternalDirectory(
    id: string,
    path: string,
    access: InternalWorkspaceAccess,
    reset = false,
  ): Promise<string> {
    const absolute = await this.resolveInternal(id, path, access, {
      allowMissing: true,
      createParent: true,
    });
    if (reset) await rm(absolute, { recursive: true, force: true });
    await mkdir(absolute, { recursive: true, mode: 0o700 });
    return absolute;
  }

  async removeInternal(
    id: string,
    path: string,
    access: InternalWorkspaceAccess,
  ): Promise<void> {
    const absolute = await this.resolveInternal(id, path, access, {
      allowMissing: true,
    });
    await rm(absolute, { recursive: true, force: true });
  }

  async replaceDirectory(
    id: string,
    source: string,
    destinationRelative: string,
  ): Promise<void> {
    validateRelativePath(destinationRelative);
    assertCondition(
      !isReservedPath(destinationRelative),
      "RESERVED_WORKSPACE_PATH",
      "The workspace internal root is reserved",
    );
    const destination = await this.resolve(id, destinationRelative, {
      allowMissing: true,
      createParent: true,
    });
    this.assertMutable(id, destination);
    const operationRoot = join(this.#internalRoot, randomUUID());
    const staged = join(operationRoot, "staged");
    const backup = join(operationRoot, "backup");
    let destinationBackedUp = false;
    await mkdir(operationRoot, { recursive: false, mode: 0o700 });
    try {
      const sourceInfo = await stat(source);
      assertCondition(
        sourceInfo.isDirectory(),
        "INVALID_DIRECTORY",
        "Replacement source is not a directory",
      );
      await cp(source, staged, {
        recursive: true,
        dereference: false,
        errorOnExist: true,
      });
      const reservedEntry = (await readdir(staged, { withFileTypes: true })).find(
        (entry) => isReservedPath(join(destinationRelative, entry.name)),
      );
      assertCondition(
        !reservedEntry,
        "RESERVED_WORKSPACE_PATH",
        "Acquired content contains the reserved internal root",
      );
      const workspaceUsage = await scanUsage(this.get(id).root);
      const previousUsage = await pathUsage(destination);
      const stagedUsage = await scanUsage(staged);
      this.assertProjectedUsage({
        fileCount:
          workspaceUsage.fileCount -
          previousUsage.fileCount +
          stagedUsage.fileCount,
        totalFileBytes:
          workspaceUsage.totalFileBytes -
          previousUsage.totalFileBytes +
          stagedUsage.totalFileBytes,
      });
      try {
        await rename(destination, backup);
        destinationBackedUp = true;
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
      try {
        await rename(staged, destination);
      } catch (error) {
        if (destinationBackedUp) {
          await rm(destination, { recursive: true, force: true });
          await rename(backup, destination);
          destinationBackedUp = false;
        }
        throw error;
      }
    } finally {
      if (destinationBackedUp) {
        await rm(backup, { recursive: true, force: true });
      }
      await rm(operationRoot, { recursive: true, force: true });
    }
  }

  async exportFiles(id: string, files: string[]): Promise<Artifact> {
    assertCondition(files.length > 0, "INVALID_EXPORT", "At least one file is required");
    const artifactId = createOpaqueId("artifact");
    const root = join(this.#artifactRoot, artifactId);
    await mkdir(root, { recursive: false, mode: 0o700 });
    const exported: string[] = [];
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      for (const input of [...new Set(files)].sort()) {
        validateRelativePath(input);
        const source = await this.resolve(id, input);
        const info = await stat(source);
        assertCondition(info.isFile(), "INVALID_EXPORT", "Only regular files can be exported");
        const destination = join(root, input);
        await mkdir(dirname(destination), { recursive: true });
        const content = await readFile(source);
        await writeFile(destination, content, { mode: 0o600 });
        hash.update(input);
        hash.update("\0");
        hash.update(content);
        bytes += content.byteLength;
        exported.push(input.replaceAll("\\", "/"));
      }
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
    const artifact: Artifact & { root: string } = {
      artifactId,
      sha256: hash.digest("hex"),
      bytes,
      files: exported,
      root,
    };
    this.#artifacts.set(artifactId, artifact);
    return {
      artifactId: artifact.artifactId,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      files: artifact.files,
    };
  }

  async remove(id: string): Promise<void> {
    const workspace = this.get(id);
    await rm(workspace.root, { recursive: true, force: true });
    this.#workspaces.delete(id);
  }

  artifactPath(artifactId: string): string {
    const artifact = this.#artifacts.get(artifactId);
    assertCondition(artifact, "ARTIFACT_NOT_FOUND", "Artifact does not exist");
    return artifact.root;
  }
}
