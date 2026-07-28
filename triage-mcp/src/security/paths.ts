import {
  lstat,
  mkdir,
  realpath,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { assertCondition, TriageError } from "../errors.js";

const windowsDevicePath = /^(?:\\\\[?.]\\|[A-Za-z]:|\\\\)/u;

export function validateRelativePath(input: string): string {
  assertCondition(input.length > 0, "INVALID_PATH", "Path cannot be empty");
  assertCondition(
    !input.includes("\0"),
    "INVALID_PATH",
    "Path contains a NUL byte",
  );
  assertCondition(
    !isAbsolute(input) && !windowsDevicePath.test(input),
    "INVALID_PATH",
    "Only relative paths are accepted",
  );
  const normalizedSeparators = input.replaceAll("\\", "/");
  assertCondition(
    !normalizedSeparators.split("/").some((part) => part === ".."),
    "PATH_TRAVERSAL",
    "Parent path segments are not allowed",
  );
  assertCondition(
    !normalizedSeparators
      .split("/")
      .some((part) => part.includes(":")),
    "INVALID_PATH",
    "Alternate data streams and drive syntax are not allowed",
  );
  assertCondition(
    parse(input).root === "",
    "INVALID_PATH",
    "Rooted paths are not allowed",
  );
  return input;
}

export function isPathContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

async function nearestExistingParent(path: string): Promise<string> {
  let current = path;
  for (;;) {
    try {
      await lstat(current);
      return current;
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
      const parent = dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

export async function resolveWorkspacePath(
  root: string,
  input: string,
  options: { allowMissing?: boolean; createParent?: boolean } = {},
): Promise<string> {
  validateRelativePath(input);
  const rootReal = await realpath(root);
  const lexical = resolve(rootReal, input);
  assertCondition(
    isPathContained(rootReal, lexical),
    "PATH_TRAVERSAL",
    "Path escapes the workspace",
  );

  if (options.createParent) {
    const parent = dirname(lexical);
    const existingParent = await nearestExistingParent(parent);
    const existingReal = await realpath(existingParent);
    assertCondition(
      isPathContained(rootReal, existingReal),
      "SYMLINK_ESCAPE",
      "Path follows a symlink outside the workspace",
    );
    await mkdir(parent, { recursive: true });
    const createdParentReal = await realpath(parent);
    assertCondition(
      isPathContained(rootReal, createdParentReal),
      "SYMLINK_ESCAPE",
      "Created path parent follows a symlink outside the workspace",
    );
  }

  try {
    const targetReal = await realpath(lexical);
    assertCondition(
      isPathContained(rootReal, targetReal),
      "SYMLINK_ESCAPE",
      "Path follows a symlink outside the workspace",
    );
    return targetReal;
  } catch (error) {
    if (
      options.allowMissing &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      const parent = await nearestExistingParent(dirname(lexical));
      const parentReal = await realpath(parent);
      assertCondition(
        isPathContained(rootReal, parentReal),
        "SYMLINK_ESCAPE",
        "Path parent follows a symlink outside the workspace",
      );
      return lexical;
    }
    throw error;
  }
}

export async function assertNoSymlinks(root: string): Promise<void> {
  const rootInfo = await stat(root);
  if (!rootInfo.isDirectory()) {
    throw new TriageError("INVALID_WORKSPACE", "Workspace root is not a directory");
  }

  const { readdir } = await import("node:fs/promises");
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!current) continue;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = resolve(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new TriageError(
          "SYMLINK_NOT_ALLOWED",
          "Repositories containing symbolic links are not accepted",
          { path: relative(root, full) },
        );
      }
      if (entry.isDirectory()) queue.push(full);
    }
  }
}

export async function assertSymlinksContained(
  root: string,
  boundary: string,
): Promise<void> {
  const rootReal = await realpath(root);
  const boundaryReal = await realpath(boundary);
  assertCondition(
    isPathContained(boundaryReal, rootReal),
    "SYMLINK_ESCAPE",
    "Scan root is outside its boundary",
  );
  const { readdir } = await import("node:fs/promises");
  const queue = [rootReal];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!current) continue;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = resolve(current, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await realpath(full);
        assertCondition(
          isPathContained(boundaryReal, target),
          "SYMLINK_ESCAPE",
          "Installed content contains a symlink outside the workspace",
          { path: relative(boundaryReal, full) },
        );
      } else if (entry.isDirectory()) {
        queue.push(full);
      }
    }
  }
}
