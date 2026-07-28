import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCondition, TriageError } from "./errors.js";
import { createOpaqueId, isOpaqueId } from "./ids.js";
import { runProcess } from "./security/process.js";
import type { ServerConfig } from "./config.js";
import {
  internalWorkspaceAccess,
  type WorkspaceManager,
} from "./workspaces.js";
import type { CompilerService } from "./compilers.js";

interface LspSession {
  sessionId: string;
  workspaceId: string;
  compilerId: string;
  projectDirectory: string;
  createdAt: string;
}

interface PendingEdit {
  editId: string;
  sessionId: string;
  changes: Array<{
    file: string;
    offset: number;
    length: number;
    newText: string;
    sha256: string;
  }>;
}

export interface LspRequest {
  kind:
    | "diagnostics"
    | "hover"
    | "completion"
    | "definition"
    | "references"
    | "rename"
    | "documentSymbols"
    | "formatting";
  file?: string;
  line?: number;
  character?: number;
  newName?: string;
}

export class LspService {
  readonly #config: ServerConfig;
  readonly #workspaces: WorkspaceManager;
  readonly #compilers: CompilerService;
  readonly #sessions = new Map<string, LspSession>();
  readonly #edits = new Map<string, PendingEdit>();

  constructor(
    config: ServerConfig,
    workspaces: WorkspaceManager,
    compilers: CompilerService,
  ) {
    this.#config = config;
    this.#workspaces = workspaces;
    this.#compilers = compilers;
  }

  async start(input: {
    workspaceId: string;
    compilerId: string;
    projectDirectory: string;
  }): Promise<object> {
    const compiler = this.#compilers.get(input.compilerId);
    assertCondition(
      compiler.workspaceId === input.workspaceId,
      "COMPILER_WORKSPACE_MISMATCH",
      "Compiler belongs to a different workspace",
    );
    assertCondition(
      compiler.implementation === "tsc",
      "LSP_UNSUPPORTED_COMPILER",
      "The V1 language-service harness supports the classic TypeScript package only",
    );
    await stat(join(compiler.packageRoot, "lib", "typescript.js")).catch(() => {
      throw new TriageError(
        "LSP_UNSUPPORTED_COMPILER",
        "This compiler package does not expose the classic TypeScript language-service API",
      );
    });
    const projectDirectory = await this.#workspaces.resolve(
      input.workspaceId,
      input.projectDirectory,
    );
    const sessionId = createOpaqueId("lsp");
    this.#sessions.set(sessionId, {
      sessionId,
      workspaceId: input.workspaceId,
      compilerId: input.compilerId,
      projectDirectory,
      createdAt: new Date().toISOString(),
    });
    return {
      sessionId,
      compilerId: input.compilerId,
      projectDirectory: input.projectDirectory,
      protocol: "fixed TypeScript language-service requests (not an arbitrary LSP transport)",
    };
  }

  get(sessionId: string): LspSession {
    assertCondition(
      isOpaqueId(sessionId, "lsp"),
      "INVALID_LSP_SESSION_ID",
      "LSP session ID is malformed",
    );
    const session = this.#sessions.get(sessionId);
    assertCondition(session, "LSP_SESSION_NOT_FOUND", "LSP session does not exist");
    return session;
  }

  async request(sessionId: string, request: LspRequest): Promise<object> {
    const session = this.get(sessionId);
    const compiler = this.#compilers.get(session.compilerId);
    if (request.file) {
      await this.#workspaces.resolve(
        session.workspaceId,
        relative(
          this.#workspaces.get(session.workspaceId).root,
          join(session.projectDirectory, request.file),
        ),
      );
    }
    assertCondition(
      request.line === undefined ||
        (Number.isInteger(request.line) && request.line >= 0),
      "INVALID_LSP_POSITION",
      "Line must be a non-negative integer",
    );
    assertCondition(
      request.character === undefined ||
        (Number.isInteger(request.character) && request.character >= 0),
      "INVALID_LSP_POSITION",
      "Character must be a non-negative integer",
    );
    const worker = fileURLToPath(new URL("./lsp-worker.js", import.meta.url));
    const workspaceRoot = this.#workspaces.get(session.workspaceId).root;
    const processHome = await this.#workspaces.prepareInternalDirectory(
      session.workspaceId,
      `.triage/lsp/${session.sessionId}/home`,
      internalWorkspaceAccess,
      true,
    );
    const processTemp = await this.#workspaces.prepareInternalDirectory(
      session.workspaceId,
      `.triage/lsp/${session.sessionId}/temp`,
      internalWorkspaceAccess,
      true,
    );
    const result = await runProcess({
      executable: process.execPath,
      args: [worker],
      cwd: workspaceRoot,
      timeoutMs: Math.min(this.#config.defaultLimits.wallTimeSeconds * 1_000, 120_000),
      outputLimitBytes: this.#config.defaultLimits.outputKb * 1024,
      stdin: JSON.stringify({
        compilerModule: join(compiler.packageRoot, "lib", "typescript.js"),
        workspaceRoot: this.#workspaces.get(session.workspaceId).root,
        projectDirectory: session.projectDirectory,
        request,
      }),
      env: {
        HOME: processHome,
        USERPROFILE: processHome,
        TEMP: processTemp,
        TMP: processTemp,
        TMPDIR: processTemp,
        APPDATA: processHome,
        LOCALAPPDATA: processHome,
        NODE_OPTIONS: `--max-old-space-size=${this.#config.defaultLimits.memoryMb}`,
      },
    });
    assertCondition(
      result.exitReason === "completed" && result.exitCode === 0,
      result.exitReason === "timeout" ? "LSP_TIMEOUT" : "LSP_REQUEST_FAILED",
      "Language-service request failed",
      { stderr: result.stderr, exitReason: result.exitReason },
    );
    const response = JSON.parse(result.stdout) as {
      result: unknown;
      fileCount: number;
    };
    let editId: string | undefined;
    if (
      (request.kind === "rename" || request.kind === "formatting") &&
      response.result &&
      typeof response.result === "object"
    ) {
      const rawChanges =
        request.kind === "rename"
          ? (response.result as { changes?: PendingEdit["changes"] }).changes
          : (response.result as PendingEdit["changes"]);
      if (Array.isArray(rawChanges) && rawChanges.length > 0) {
        const changes: PendingEdit["changes"] = [];
        for (const change of rawChanges) {
          const relativePath = relative(
            this.#workspaces.get(session.workspaceId).root,
            join(session.projectDirectory, change.file),
          );
          const absolute = await this.#workspaces.resolve(
            session.workspaceId,
            relativePath,
          );
          this.#workspaces.assertMutable(session.workspaceId, absolute);
          const content = await readFile(absolute, "utf8");
          changes.push({
            file: change.file,
            offset: change.offset,
            length: change.length,
            newText: change.newText,
            sha256: createHash("sha256").update(content).digest("hex"),
          });
        }
        editId = createOpaqueId("edit");
        this.#edits.set(editId, { editId, sessionId, changes });
      }
    }
    return {
      sessionId,
      request,
      result: response.result,
      fileCount: response.fileCount,
      ...(editId ? { editId } : {}),
      untrustedContent: true,
    };
  }

  async applyEdit(sessionId: string, editId: string): Promise<object> {
    const session = this.get(sessionId);
    const edit = this.#edits.get(editId);
    assertCondition(
      edit && edit.sessionId === sessionId,
      "EDIT_NOT_FOUND",
      "Edit does not exist for this session",
    );
    const grouped = new Map<string, PendingEdit["changes"]>();
    for (const change of edit.changes) {
      const list = grouped.get(change.file) ?? [];
      list.push(change);
      grouped.set(change.file, list);
    }
    const prepared: Array<{
      file: string;
      absolute: string;
      original: string;
      content: string;
    }> = [];
    for (const [file, changes] of grouped) {
      const relativePath = relative(
        this.#workspaces.get(session.workspaceId).root,
        join(session.projectDirectory, file),
      );
      const absolute = await this.#workspaces.resolve(
        session.workspaceId,
        relativePath,
      );
      this.#workspaces.assertMutable(session.workspaceId, absolute);
      const original = await readFile(absolute, "utf8");
      const expectedHash = changes[0]?.sha256;
      assertCondition(
        changes.every((change) => change.sha256 === expectedHash) &&
          expectedHash ===
            createHash("sha256").update(original).digest("hex"),
        "STALE_LSP_EDIT",
        "File changed after the edit was computed",
      );
      let content = original;
      const ordered = [...changes].sort((a, b) => b.offset - a.offset);
      let nextOffset = content.length;
      for (const change of ordered) {
        assertCondition(
          change.offset >= 0 &&
            change.length >= 0 &&
            change.offset + change.length <= original.length &&
            change.offset + change.length <= nextOffset,
          "INVALID_LSP_EDIT",
          "Language-service edits were outside or overlapped within the file",
        );
        nextOffset = change.offset;
        content =
          content.slice(0, change.offset) +
          change.newText +
          content.slice(change.offset + change.length);
      }
      prepared.push({ file, absolute, original, content });
    }
    const usage = await this.#workspaces.usage(session.workspaceId);
    this.#workspaces.assertProjectedUsage({
      fileCount: usage.fileCount,
      totalFileBytes:
        usage.totalFileBytes +
        prepared.reduce(
          (delta, item) =>
            delta +
            Buffer.byteLength(item.content) -
            Buffer.byteLength(item.original),
          0,
        ),
    });
    const written: typeof prepared = [];
    try {
      for (const item of prepared) {
        await writeFile(item.absolute, item.content, {
          encoding: "utf8",
          mode: 0o600,
          flag: "w",
        });
        written.push(item);
      }
    } catch (error) {
      await Promise.allSettled(
        written.map((item) =>
          writeFile(item.absolute, item.original, {
            encoding: "utf8",
            mode: 0o600,
            flag: "w",
          }),
        ),
      );
      throw error;
    }
    this.#edits.delete(editId);
    return { sessionId, editId, appliedFiles: [...grouped.keys()] };
  }

  stop(sessionId: string): object {
    this.get(sessionId);
    this.#sessions.delete(sessionId);
    for (const [editId, edit] of this.#edits) {
      if (edit.sessionId === sessionId) this.#edits.delete(editId);
    }
    return { sessionId, stopped: true };
  }
}
