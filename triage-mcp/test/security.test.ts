import assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import { WorkspaceManager } from "../src/workspaces.js";
import { loadConfig } from "../src/config.js";
import {
  isPublicAddress,
  validateAllowedUrl,
} from "../src/security/network.js";
import { runProcess } from "../src/security/process.js";
import { compilerValidation } from "../src/compilers.js";
import {
  dependencyValidation,
  validateDependencySpec,
} from "../src/dependencies.js";
import { repositoryValidation } from "../src/repository.js";
import { TriageError } from "../src/errors.js";
import { parseIssueUrl } from "../src/github.js";

const testRoots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = resolve(".test-data", randomUUID());
  testRoots.push(root);
  await mkdir(root, { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(
    testRoots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

test("workspace paths reject traversal, drive syntax, and alternate data streams", async () => {
  const root = await makeRoot();
  const limits = {
    ...loadConfig().defaultLimits,
    fileCount: 10,
    totalFileBytes: 1_000,
  };
  const workspaces = new WorkspaceManager(root, limits);
  await workspaces.initialize();
  const workspace = await workspaces.create("inline-repro");

  for (const path of ["../escape.ts", "..\\escape.ts", "C:\\escape.ts", "file.ts:secret"]) {
    await assert.rejects(
      workspaces.writeFile(workspace.id, path, "bad"),
      (error: unknown) =>
        error instanceof TriageError &&
        ["PATH_TRAVERSAL", "INVALID_PATH"].includes(error.code),
    );
  }
  await workspaces.writeFile(workspace.id, "src/index.ts", "export {};\n");
  const result = (await workspaces.readFile(
    workspace.id,
    "src/index.ts",
  )) as { content: string };
  assert.equal(result.content, "export {};\n");
  await assert.rejects(
    workspaces.writeFile(workspace.id, ".triage/user.ts", "bad"),
    (error: unknown) =>
      error instanceof TriageError &&
      error.code === "RESERVED_WORKSPACE_PATH",
  );
});

test("workspace access rejects a symlink escape when the OS permits symlinks", async (t) => {
  const root = await makeRoot();
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "secret");
  const workspaces = new WorkspaceManager(
    join(root, "managed"),
    loadConfig().defaultLimits,
  );
  await workspaces.initialize();
  const workspace = await workspaces.create("inline-repro");
  try {
    await symlink(outside, join(workspace.root, "link"), "junction");
  } catch (error) {
    if (
      process.platform === "win32" &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["EPERM", "EACCES", "UNKNOWN"].includes(String(error.code))
    ) {
      t.skip("Windows symlink privilege is unavailable");
      return;
    }
    throw error;
  }
  await assert.rejects(
    workspaces.readFile(workspace.id, "link/secret.txt"),
    (error: unknown) =>
      error instanceof TriageError && error.code === "SYMLINK_ESCAPE",
  );
});

test("URL validation requires allowlisted HTTPS hosts and public addresses", () => {
  assert.equal(
    validateAllowedUrl(
      "https://api.github.com/repos/microsoft/TypeScript",
      "text",
    ).hostname,
    "api.github.com",
  );
  for (const url of [
    "http://github.com/microsoft/TypeScript",
    "https://localhost/resource",
    "https://example.com/resource",
    "https://user:pass@github.com/resource",
    "https://github.com:444/resource",
  ]) {
    assert.throws(() => validateAllowedUrl(url, "text"), TriageError);
  }
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "169.254.1.1",
    "0.0.0.0",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress("8.8.8.8"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
});

test("process execution uses literal argv without a shell", async () => {
  const root = await makeRoot();
  const marker = join(root, "injected.txt");
  const hostile = `;require('node:fs').writeFileSync(${JSON.stringify(marker)},'owned')`;
  const result = await runProcess({
    executable: process.execPath,
    args: ["-e", "process.stdout.write(process.argv[1])", hostile],
    cwd: root,
    timeoutMs: 5_000,
    outputLimitBytes: 4_096,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, hostile);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});

test("wall-clock timeout kills the child process tree", async () => {
  const root = await makeRoot();
  const marker = join(root, "grandchild.txt");
  const childScript = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'late'),1000)`;
  const parentScript = [
    "const {spawn}=require('node:child_process');",
    `spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:'ignore'});`,
    "setInterval(()=>{},1000);",
  ].join("");
  const started = Date.now();
  const result = await runProcess({
    executable: process.execPath,
    args: ["-e", parentScript],
    cwd: root,
    timeoutMs: 150,
    outputLimitBytes: 4_096,
  });
  assert.equal(result.exitReason, "timeout");
  assert.ok(Date.now() - started < 5_000);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_200));
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});

test("compiler option builder rejects raw or hazardous argument surfaces", () => {
  assert.deepEqual(compilerValidation.optionArguments({ strict: true }), [
    "--strict",
    "true",
  ]);
  assert.throws(
    () => compilerValidation.optionArguments({ plugins: [] }),
    (error: unknown) =>
      error instanceof TriageError && error.code === "UNSAFE_COMPILER_OPTION",
  );
  assert.throws(
    () => compilerValidation.optionArguments({ target: "ES2022\n--watch" }),
    TriageError,
  );
});

test("workspace quotas apply to new files and overwrites", async () => {
  const root = await makeRoot();
  const workspaces = new WorkspaceManager(root, {
    ...loadConfig().defaultLimits,
    fileCount: 1,
    totalFileBytes: 5,
  });
  await workspaces.initialize();
  const workspace = await workspaces.create("inline-repro");
  await workspaces.writeFile(workspace.id, "one.ts", "12345");
  await assert.rejects(
    workspaces.writeFile(workspace.id, "two.ts", ""),
    (error: unknown) =>
      error instanceof TriageError && error.code === "WORKSPACE_FILE_QUOTA",
  );
  await assert.rejects(
    workspaces.writeFile(workspace.id, "one.ts", "123456"),
    (error: unknown) =>
      error instanceof TriageError && error.code === "WORKSPACE_BYTE_QUOTA",
  );
});

test("replaceDirectory preserves the destination when staged content exceeds quota", async () => {
  const root = await makeRoot();
  const workspaces = new WorkspaceManager(join(root, "managed"), {
    ...loadConfig().defaultLimits,
    fileCount: 10,
    totalFileBytes: 10,
  });
  await workspaces.initialize();
  const workspace = await workspaces.create("inline-repro");
  await workspaces.writeFile(workspace.id, "destination/original.txt", "old");
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "large.txt"), "01234567890");
  await assert.rejects(
    workspaces.replaceDirectory(workspace.id, source, "destination"),
    (error: unknown) =>
      error instanceof TriageError &&
      error.code === "WORKSPACE_BYTE_QUOTA",
  );
  assert.equal(
    await readFile(join(workspace.root, "destination", "original.txt"), "utf8"),
    "old",
  );
  await assert.rejects(readFile(join(workspace.root, "destination", "large.txt")), {
    code: "ENOENT",
  });
});

test("dependency and lockfile validation rejects non-registry sources", () => {
  validateDependencySpec("typescript", "^5.9.0");
  for (const spec of [
    "file:../package",
    "workspace:*",
    "git+https://github.com/user/repo.git",
    "https://example.com/package.tgz",
    "../package",
  ]) {
    assert.throws(
      () => validateDependencySpec("malicious", spec),
      (error: unknown) =>
        error instanceof TriageError && error.code === "UNSAFE_DEPENDENCY",
      spec,
    );
  }
  assert.throws(
    () =>
      dependencyValidation.validatePackageLock(
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "node_modules/x": {
              version: "1.0.0",
              resolved: "https://example.com/x.tgz",
            },
          },
        }),
      ),
    (error: unknown) =>
      error instanceof TriageError && error.code === "UNSAFE_LOCKFILE_SOURCE",
  );
  assert.throws(
    () =>
      dependencyValidation.validatePackageLock(
        JSON.stringify({
          lockfileVersion: 2,
          packages: {},
          dependencies: {
            safe: {
              version: "1.0.0",
              resolved:
                "https://registry.npmjs.org/safe/-/safe-1.0.0.tgz",
              dependencies: {
                transitive: {
                  version: "1.0.0",
                  resolved: "https://example.com/transitive.tgz",
                },
              },
            },
          },
        }),
      ),
    (error: unknown) =>
      error instanceof TriageError && error.code === "UNSAFE_LOCKFILE_SOURCE",
  );
  assert.throws(
    () =>
      dependencyValidation.validateYarnLock(
        '"x@file:../x":\n  resolution: "x@file:../x"\n',
      ),
    TriageError,
  );
  assert.throws(
    () =>
      dependencyValidation.validateYarnLock(
        [
          '"x@npm:1.0.0":',
          '  resolution: "x@https://example.com/x.tgz"',
          "",
        ].join("\n"),
      ),
    (error: unknown) =>
      error instanceof TriageError && error.code === "UNSAFE_LOCKFILE_SOURCE",
  );
});

test("repository URL and ref validation rejects transport and option injection", () => {
  assert.equal(
    repositoryValidation
      .validateRepositoryUrl("https://github.com/microsoft/TypeScript")
      .toString(),
    "https://github.com/microsoft/TypeScript.git",
  );
  for (const url of [
    "ssh://git@github.com/microsoft/TypeScript",
    "file:///etc/passwd",
    "https://user:token@github.com/microsoft/TypeScript",
    "https://gitlab.com/microsoft/TypeScript",
  ]) {
    assert.throws(
      () => repositoryValidation.validateRepositoryUrl(url),
      TriageError,
    );
  }
  for (const ref of ["--upload-pack=evil", "../main", "main..other", "x@{1}"]) {
    assert.throws(() => repositoryValidation.validateRef(ref), TriageError);
  }
});

test("issue URL parsing accepts any canonical GitHub repository", () => {
  assert.deepEqual(
    parseIssueUrl("https://github.com/microsoft/typescript-go/issues/4773"),
    {
      owner: "microsoft",
      repository: "typescript-go",
      issueNumber: 4773,
    },
  );
  for (const url of [
    "http://github.com/microsoft/typescript-go/issues/4773",
    "https://github.com/microsoft/typescript-go/pull/4773",
    "https://github.com/microsoft/typescript-go/issues/4773?query=1",
    "https://github.com/microsoft%2Ftypescript-go/issues/4773",
    "https://user@github.com/microsoft/typescript-go/issues/4773",
  ]) {
    assert.throws(
      () => parseIssueUrl(url),
      (error: unknown) =>
        error instanceof TriageError && error.code === "INVALID_ISSUE_URL",
    );
  }
});
