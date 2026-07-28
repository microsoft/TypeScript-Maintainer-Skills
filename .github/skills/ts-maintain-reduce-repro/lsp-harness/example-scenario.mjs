// Example LSP scenario + smoke test for `tsgo --lsp --stdio`.
//
// Run it standalone to verify the harness works end to end:
//
//     node example-scenario.mjs            # uses a generated demo project
//     node example-scenario.mjs --trace    # + dump every LSP message
//     node example-scenario.mjs --project <dir> --file src/foo.ts
//
// COPY THIS FILE when debugging a real LSP bug, point it at your repro, and
// edit the `scenario()` body. The harness (lsp-client.mjs) rarely needs edits.

import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LspClient } from "./lsp-client.mjs";
import {
  markerPosition,
  completionLabels,
  completionItems,
  makeChecker,
} from "./helpers.mjs";

function parseArgs(argv) {
  const args = { trace: false, project: null, file: "index.ts" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--trace") args.trace = true;
    else if (argv[i] === "--project") args.project = resolve(argv[++i]);
    else if (argv[i] === "--file") args.file = argv[++i];
  }
  return args;
}

/** Create a tiny self-contained TS project so the smoke test needs no repo. */
function createDemoProject() {
  const root = mkdtempSync(join(tmpdir(), "tsgo-lsp-demo-"));
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify(
      { compilerOptions: { strict: true, target: "ES2022", module: "NodeNext" } },
      null,
      2,
    ),
  );
  // A *valid* file (no parse errors) so the "no diagnostics" check is meaningful.
  const src = [
    "export interface Point {",
    "    x: number;",
    "    y: number;",
    "}",
    "",
    "export function dist(p: Point): number {",
    "    return Math.sqrt(p.x ** 2 + p.y ** 2);",
    "}",
    "",
    "export const origin: Point = { x: 0, y: 0 };",
    "",
  ].join("\n");
  writeFileSync(join(root, "index.ts"), src);
  return { root, file: "index.ts" };
}

async function scenario(client, file, check, isDemo) {
  const fs = await import("node:fs");
  const baseText = fs.readFileSync(file, "utf8");

  // 1. Handshake.
  const init = await client.initialize();
  check(!!init?.capabilities, "server returned capabilities on initialize");
  check(
    !!client.serverCapabilities?.completionProvider,
    "server advertises completion support",
  );

  // 2. Open the (valid) document.
  client.didOpen(file, baseText);

  // 3. Pull diagnostics (deterministic; tsgo advertises a diagnosticProvider).
  //    A valid file should have none.
  const diags = await client.pullDiagnostics(file);
  check(Array.isArray(diags), "pull diagnostics returned an array");
  if (isDemo) {
    check(diags.length === 0, `valid demo file has no diagnostics (got ${diags.length})`);
  } else {
    console.log(`    project file has ${diags.length} diagnostic(s)`);
  }

  // 4. Edit the doc to a "completion probe" and request completions. For the
  //    demo we append `origin.` (member access on a Point); for a real project
  //    put a /*|*/ marker in the file at the spot you want to probe.
  if (isDemo) {
    const probe = baseText + "\nconst _probe = origin./*|*/;\n";
    const { text, position } = markerPosition(probe);
    client.didChange(file, text);
    const completions = await client.completion(file, position);
    const labels = completionLabels(completions);
    check(completionItems(completions).length > 0, `completion returned items (got ${labels.length})`);
    for (const name of ["x", "y"]) {
      check(labels.includes(name), `completion includes "${name}"`);
    }
    console.log("    labels: " + labels.slice(0, 15).join(", "));
  } else if (baseText.includes("/*|*/")) {
    const { text, position } = markerPosition(baseText);
    client.didChange(file, text);
    const completions = await client.completion(file, position);
    const labels = completionLabels(completions);
    check(true, `completion at marker returned ${labels.length} item(s)`);
    console.log("    labels: " + labels.slice(0, 15).join(", "));
  }

  // 5. Edit to introduce a type error, then re-pull diagnostics.
  const broken = baseText + "\nconst _bad: number = \"not a number\";\n";
  client.didChange(file, broken);
  const diags2 = await client.pullDiagnostics(file);
  check(
    diags2.some((d) => /not assignable/i.test(d.message || "")),
    "edit producing a type error surfaces a diagnostic",
  );

  // 6. Hover near the start of the file (sanity check, no crash).
  const hover = await client.hover(file, { line: 0, character: 17 });
  check(hover === null || typeof hover === "object", "hover responded");

  // 7. The server must still be alive after all of that.
  check(!client.crashed, "server did not crash during the scenario");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  let root, file, isDemo;
  if (args.project) {
    root = args.project;
    file = args.file;
    isDemo = false;
    if (!existsSync(join(root, file))) {
      throw new Error(`file not found: ${join(root, file)}`);
    }
  } else {
    const demo = createDemoProject();
    root = demo.root;
    file = demo.file;
    isDemo = true;
    console.log(`Using generated demo project at ${root}`);
  }

  const absFile = join(root, file);
  const check = makeChecker();
  const client = new LspClient({ cwd: root, trace: args.trace });
  client.start();

  let fatal = null;
  try {
    await scenario(client, absFile, check, isDemo);
  } catch (e) {
    fatal = e;
    console.log(`  \u2717 scenario threw: ${e.message}`);
    if (e.stderr) console.log("--- tsgo stderr ---\n" + e.stderr);
  } finally {
    await client.shutdown();
  }

  const { count, failures } = check.summary();
  console.log(
    `\n${count - failures.length}/${count} checks passed` +
      (failures.length ? `; FAILURES:\n - ${failures.join("\n - ")}` : ""),
  );
  process.exit(fatal || failures.length ? 1 : 0);
}

main();
