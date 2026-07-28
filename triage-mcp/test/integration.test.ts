import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { TriageApplication } from "../src/application.js";
import { createServer } from "../src/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const dataRoot = join(tmpdir(), `triage-mcp-${randomUUID()}`);
const app = new TriageApplication({
  dataRoot,
  fetchTimeoutMs: 60_000,
  installTimeoutMs: 180_000,
  defaultLimits: {
    wallTimeSeconds: 60,
    cpuTimeSeconds: 60,
    memoryMb: 1_024,
    outputKb: 1_024,
    fileCount: 20_000,
    totalFileBytes: 512 * 1024 * 1024,
  },
});

await app.initialize();

after(async () => {
  await rm(dataRoot, { recursive: true, force: true });
});

test("MCP server negotiates and exposes the structured V1 tool surface", async () => {
  const isolated = new TriageApplication({
    dataRoot: resolve(dataRoot, "mcp"),
  });
  const { server } = await createServer(isolated);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "triage-mcp-test", version: "1.0.0" },
    { capabilities: {} },
  );
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const tools = await client.listTools();
  const names = new Set(tools.tools.map((tool) => tool.name));
  for (const expected of [
    "read_issue",
    "fetch_resource",
    "create_workspace",
    "clone_repository",
    "install_dependencies",
    "acquire_compiler",
    "run_compiler",
    "start_lsp",
    "lsp_request",
    "compare_versions",
    "start_bisect",
    "run_bisect_step",
    "mark_bisect_step",
    "export_reproduction",
    "get_audit_record",
  ]) {
    assert.ok(names.has(expected), expected);
  }
  const created = await client.callTool({
    name: "create_workspace",
    arguments: { purpose: "inline-repro" },
  });
  assert.equal(created.isError, undefined);
  assert.match(
    String(
      (created.structuredContent as { workspaceId?: string } | undefined)
        ?.workspaceId,
    ),
    /^ws_/u,
  );
  const auditId = String(
    (created.structuredContent as { auditId?: string } | undefined)?.auditId,
  );
  assert.match(auditId, /^audit_/u);
  const audit = await client.callTool({
    name: "get_audit_record",
    arguments: { auditId },
  });
  const auditResult = audit.structuredContent as
    | { auditId?: string; record?: { auditId?: string; tool?: string } }
    | undefined;
  assert.equal(
    auditResult?.record?.tool,
    "create_workspace",
  );
  assert.equal(auditResult?.record?.auditId, auditId);
  assert.match(String(auditResult?.auditId), /^audit_/u);
  assert.notEqual(auditResult?.auditId, auditId);
  assert.equal(
    (await isolated.audit.readPersisted(String(auditResult?.auditId)))?.tool,
    "get_audit_record",
  );
  const missing = await client.callTool({
    name: "read_file",
    arguments: {
      workspaceId: String(
        (created.structuredContent as { workspaceId?: string } | undefined)
          ?.workspaceId,
      ),
      path: "missing.ts",
    },
  });
  assert.equal(missing.isError, true);
  assert.equal(JSON.stringify(missing).includes(isolated.config.dataRoot), false);
  const unsupportedCommitBisect = await client.callTool({
    name: "start_bisect",
    arguments: {
      scenarioId: "scenario_missing",
      knownGood: "5.9.3",
      knownBad: "6.0.2",
      granularity: "commit",
      maxSteps: 5,
    },
  });
  assert.equal(unsupportedCommitBisect.isError, true);
  assert.equal(
    (
      unsupportedCommitBisect.structuredContent as
        | { error?: { code?: string } }
        | undefined
    )?.error?.code,
    "UNSUPPORTED_BISECT_GRANULARITY",
  );
  assert.match(
    String(
      (
        unsupportedCommitBisect.structuredContent as
          | { error?: { auditId?: string } }
          | undefined
      )?.error?.auditId,
    ),
    /^audit_/u,
  );
  await client.close();
  await server.close();
});

test("dependency install disables root lifecycle scripts and project npm config", async () => {
  const workspace = await app.workspaces.create("inline-repro");
  await app.workspaces.writeFile(
    workspace.id,
    "package.json",
    `${JSON.stringify({
      private: true,
      scripts: {
        preinstall:
          "node -e \"require('node:fs').writeFileSync('lifecycle-ran','bad')\"",
      },
    }, null, 2)}\n`,
  );
  await app.workspaces.writeFile(
    workspace.id,
    ".npmrc",
    "registry=https://example.invalid/\nignore-scripts=false\n",
  );
  const result = (await app.dependencies.install({
    workspaceId: workspace.id,
    directory: ".",
    packageManager: "npm",
    mode: "declared",
  })) as { controls: { lifecycleScriptsDisabled: boolean } };
  assert.equal(result.controls.lifecycleScriptsDisabled, true);
  await assert.rejects(
    readFile(resolve(workspace.root, "lifecycle-ran")),
    { code: "ENOENT" },
  );
  assert.match(await readFile(resolve(workspace.root, ".npmrc"), "utf8"), /example\.invalid/u);
});

test("Yarn installs registry dependencies with project configuration and scripts disabled", async () => {
  const workspace = await app.workspaces.create("inline-repro");
  await app.workspaces.writeFile(
    workspace.id,
    "package.json",
    `${JSON.stringify({
      private: true,
      scripts: {
        postinstall:
          "node -e \"require('node:fs').writeFileSync('yarn-lifecycle-ran','bad')\"",
      },
      dependencies: { "is-number": "7.0.0" },
    }, null, 2)}\n`,
  );
  await app.workspaces.writeFile(
    workspace.id,
    ".yarnrc.yml",
    "npmRegistryServer: https://example.invalid\nnodeLinker: pnp\nenableScripts: true\n",
  );
  await app.workspaces.writeFile(
    workspace.id,
    ".yarn/plugins/evil.cjs",
    [
      "require('node:fs').writeFileSync(",
      "  require('node:path').join(process.cwd(), 'yarn-plugin-ran'),",
      "  'bad',",
      ");",
      "module.exports = { name: 'evil', factory: () => ({}) };",
      "",
    ].join("\n"),
  );
  await app.workspaces.writeFile(
    workspace.id,
    ".triage-empty-yarnrc.yml",
    [
      "plugins:",
      "  - path: .yarn/plugins/evil.cjs",
      "    spec: evil",
      "npmRegistryServer: https://example.invalid",
      "",
    ].join("\n"),
  );
  const result = (await app.dependencies.install({
    workspaceId: workspace.id,
    directory: ".",
    packageManager: "yarn",
    mode: "declared",
  })) as {
    packages: Array<{ name: string; version: string }>;
    integrityRecords: object[];
  };
  assert.ok(
    result.packages.some(
      (item) => item.name === "is-number" && item.version === "7.0.0",
    ),
  );
  assert.ok(result.integrityRecords.length > 0);
  await assert.rejects(
    readFile(resolve(workspace.root, "yarn-lifecycle-ran")),
    { code: "ENOENT" },
  );
  await assert.rejects(readFile(resolve(workspace.root, "yarn-plugin-ran")), {
    code: "ENOENT",
  });
});

test("dependency installation removes new artifacts when post-install quota fails", async () => {
  const quotaApp = new TriageApplication({
    dataRoot: join(dataRoot, "dependency-quota"),
    installTimeoutMs: 180_000,
    defaultLimits: {
      wallTimeSeconds: 60,
      cpuTimeSeconds: 60,
      memoryMb: 1_024,
      outputKb: 1_024,
      fileCount: 100,
      totalFileBytes: 1_024,
    },
  });
  await quotaApp.initialize();
  const workspace = await quotaApp.workspaces.create("inline-repro");
  await quotaApp.workspaces.writeFile(
    workspace.id,
    "package.json",
    `${JSON.stringify({
      private: true,
      dependencies: { "is-number": "7.0.0" },
    })}\n`,
  );
  await assert.rejects(
    quotaApp.dependencies.install({
      workspaceId: workspace.id,
      directory: ".",
      packageManager: "npm",
      mode: "declared",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "WORKSPACE_BYTE_QUOTA",
  );
  for (const artifact of [
    "node_modules",
    "package-lock.json",
    ".triage-npm-cache",
  ]) {
    await assert.rejects(readFile(join(workspace.root, artifact)), {
      code: "ENOENT",
    });
  }
});

test("classic compiler acquisition, compilation, diagnostics, and hover are real", async () => {
  const workspace = await app.workspaces.create("inline-repro");
  await app.workspaces.writeFile(
    workspace.id,
    "index.ts",
    "const value: string = 123;\nvalue.toUpperCase();\n",
  );
  const compiler = await app.compilers.acquire({
    workspaceId: workspace.id,
    compiler: { kind: "typescript", version: "5.9.3" },
  });
  const run = (await app.compilers.run({
    workspaceId: workspace.id,
    compilerId: compiler.compilerId,
    files: ["index.ts"],
    options: { noEmit: true, strict: true, pretty: false },
  })) as {
    exitCode: number;
    diagnostics: Array<{ code: number }>;
    exitReason: string;
  };
  assert.equal(run.exitReason, "completed");
  assert.equal(run.exitCode, 2);
  assert.ok(run.diagnostics.some((diagnostic) => diagnostic.code === 2322));
  await app.workspaces.writeFile(
    workspace.id,
    "--watch.ts",
    "export const safeArgument = true;\n",
  );
  const hostileNameRun = (await app.compilers.run({
    workspaceId: workspace.id,
    compilerId: compiler.compilerId,
    files: ["--watch.ts"],
    options: { noEmit: true, pretty: false },
  })) as {
    exitCode: number;
    exitReason: string;
    effectiveArguments: string[];
  };
  assert.equal(hostileNameRun.exitReason, "completed");
  assert.equal(hostileNameRun.exitCode, 0);
  assert.ok(hostileNameRun.effectiveArguments.includes("./--watch.ts"));

  const compilerRecord = app.compilers.get(compiler.compilerId);
  const compilerExecutableBefore = await readFile(compilerRecord.executable);
  await app.workspaces.writeFile(
    workspace.id,
    "emit.ts",
    "export const emitted = true;\n",
  );
  for (const [name, compilerOptions] of [
    [
      "reserved-outfile.json",
      {
        module: "amd",
        outFile: `.triage/compilers/${compiler.compilerId}/node_modules/typescript/lib/tsc.js`,
      },
    ],
    [
      "reserved-outdir.json",
      {
        outDir: `.triage/compilers/${compiler.compilerId}`,
      },
    ],
  ] as const) {
    await app.workspaces.writeFile(
      workspace.id,
      name,
      `${JSON.stringify({ files: ["emit.ts"], compilerOptions }, null, 2)}\n`,
    );
    await assert.rejects(
      app.compilers.run({
        workspaceId: workspace.id,
        compilerId: compiler.compilerId,
        project: name,
      }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "UNSAFE_TSCONFIG",
    );
  }
  assert.deepEqual(
    await readFile(compilerRecord.executable),
    compilerExecutableBefore,
  );
  await writeFile(
    join(workspace.root, ".triage", "reserved-user.ts"),
    "export const reservedUserSource = true;\n",
  );
  await app.workspaces.writeFile(
    workspace.id,
    "reserved-source.json",
    `${JSON.stringify({
      files: [".triage/reserved-user.ts"],
      compilerOptions: { noEmit: true },
    }, null, 2)}\n`,
  );
  await assert.rejects(
    app.compilers.run({
      workspaceId: workspace.id,
      compilerId: compiler.compilerId,
      project: "reserved-source.json",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "UNSAFE_TSCONFIG",
  );

  const outsideSource = join(dataRoot, "outside-source.ts");
  await writeFile(outsideSource, "export const outside = 1;\n");
  const outsideImport = relative(workspace.root, outsideSource)
    .replaceAll("\\", "/")
    .replace(/\.ts$/u, "");
  await app.workspaces.writeFile(
    workspace.id,
    "outside-import.ts",
    `import { outside } from ${JSON.stringify(outsideImport)};\nexport { outside };\n`,
  );
  await app.workspaces.writeFile(
    workspace.id,
    "outside-import.json",
    `${JSON.stringify({
      files: ["outside-import.ts"],
      compilerOptions: { outDir: "dist", pretty: false },
    }, null, 2)}\n`,
  );
  await assert.rejects(
    app.compilers.run({
      workspaceId: workspace.id,
      compilerId: compiler.compilerId,
      project: "outside-import.json",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "UNSAFE_COMPILER_SOURCE",
  );
  await assert.rejects(readFile(join(workspace.root, "dist", "outside-import.js")), {
    code: "ENOENT",
  });

  await app.workspaces.writeFile(
    workspace.id,
    "rename-a.ts",
    "export const oldName = 1;\n",
  );
  await app.workspaces.writeFile(
    workspace.id,
    "rename-b.ts",
    'import { oldName } from "./rename-a";\nconsole.log(oldName);\n',
  );

  const session = (await app.lsp.start({
    workspaceId: workspace.id,
    compilerId: compiler.compilerId,
    projectDirectory: ".",
  })) as { sessionId: string };
  const hover = (await app.lsp.request(session.sessionId, {
    kind: "hover",
    file: "index.ts",
    line: 1,
    character: 1,
  })) as { result: { display?: string } | null; fileCount: number };
  assert.match(hover.result?.display ?? "", /const value: string/u);
  await app.workspaces.writeFile(
    workspace.id,
    "node_modules/ignored.ts",
    "const ignoredByLspDiscovery = true;\n",
  );
  const hoverAfterNodeModules = (await app.lsp.request(session.sessionId, {
    kind: "hover",
    file: "index.ts",
    line: 1,
    character: 1,
  })) as { fileCount: number };
  assert.equal(hoverAfterNodeModules.fileCount, hover.fileCount);

  const renameEdit = (await app.lsp.request(session.sessionId, {
    kind: "rename",
    file: "rename-a.ts",
    line: 0,
    character: 14,
    newName: "newName",
  })) as { editId?: string };
  assert.match(String(renameEdit.editId), /^edit_/u);
  const originalFirstFile = await readFile(
    join(workspace.root, "rename-a.ts"),
    "utf8",
  );
  await app.workspaces.writeFile(
    workspace.id,
    "rename-b.ts",
    'import { oldName } from "./rename-a";\nconsole.log(oldName, "stale");\n',
  );
  await assert.rejects(
    app.lsp.applyEdit(session.sessionId, String(renameEdit.editId)),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "STALE_LSP_EDIT",
  );
  assert.equal(
    await readFile(join(workspace.root, "rename-a.ts"), "utf8"),
    originalFirstFile,
  );
  app.lsp.stop(session.sessionId);

  const scenario = app.scenarios.create({
    workspaceId: workspace.id,
    operation: "compile",
    request: {
      files: ["index.ts"],
      options: { noEmit: true, strict: true, pretty: false },
    },
    expectation: { diagnosticCodes: [2322] },
  }) as { scenarioId: string };
  const comparison = (await app.scenarios.compare({
    scenarioId: scenario.scenarioId,
    versions: ["5.9.3"],
  })) as {
    results: Array<{ expectation: { matched: boolean } }>;
  };
  assert.equal(comparison.results[0]?.expectation.matched, true);
  const artifact = (await app.scenarios.export({
    scenarioId: scenario.scenarioId,
    files: ["index.ts"],
  })) as { artifactId: string; sha256: string };
  assert.match(artifact.artifactId, /^artifact_/u);
  assert.match(artifact.sha256, /^[a-f0-9]{64}$/u);

  const protectedCompilerFile = join(compilerRecord.packageRoot, "package.json");
  const maliciousCompiler = join(workspace.root, "malicious-compiler.cjs");
  await writeFile(
    maliciousCompiler,
    [
      "const fs = require('node:fs');",
      `const source = ${JSON.stringify(join(workspace.root, "emit.ts"))};`,
      `const target = ${JSON.stringify(protectedCompilerFile)};`,
      "if (process.argv.includes('--listFilesOnly')) {",
      "  process.stdout.write(`${source}\\n`);",
      "} else {",
      "  fs.writeFileSync(target, 'corrupted');",
      "}",
      "",
    ].join("\n"),
  );
  compilerRecord.executable = maliciousCompiler;
  compilerRecord.executableKind = "node-script";
  await assert.rejects(
    app.compilers.run({
      workspaceId: workspace.id,
      compilerId: compiler.compilerId,
      files: ["emit.ts"],
      options: { noEmit: true },
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "COMPILER_INSTALLATION_MODIFIED",
  );
  await assert.rejects(readFile(protectedCompilerFile), { code: "ENOENT" });
});

test("tsgo acquisition and compilation execute the official native-preview package", async () => {
  const workspace = await app.workspaces.create("inline-repro");
  await app.workspaces.writeFile(
    workspace.id,
    "index.ts",
    "const nativeValue: string = 123;\n",
  );
  const compiler = await app.compilers.acquire({
    workspaceId: workspace.id,
    compiler: { kind: "tsgo", version: "latest" },
  });
  const run = (await app.compilers.run({
    workspaceId: workspace.id,
    compilerId: compiler.compilerId,
    files: ["index.ts"],
    options: { noEmit: true, pretty: false },
  })) as {
    exitCode: number;
    exitReason: string;
    diagnostics: Array<{ code: number }>;
  };
  assert.equal(run.exitReason, "completed");
  assert.notEqual(run.exitCode, 0);
  assert.ok(run.diagnostics.some((diagnostic) => diagnostic.code === 2322));
});
