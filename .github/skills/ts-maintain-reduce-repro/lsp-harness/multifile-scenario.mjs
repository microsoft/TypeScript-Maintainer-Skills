// Example of a TWO-FILE LSP scenario: cross-file completion + auto-import.
//
// The reduce-repro skill notes that module-import bugs need two files. This
// shows the pattern: open multiple documents, then drive completion / resolve /
// code actions that span files. Copy & adapt for an import-related repro.
//
//     node multifile-scenario.mjs
//
// (Resolves tsgo via @typescript/native-preview or the TSGO env var.)

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LspClient } from "./lsp-client.mjs";
import { markerPosition, completionItems } from "./helpers.mjs";
import { makeChecker } from "./helpers.mjs";

function createProject() {
  const root = mkdtempSync(join(tmpdir(), "tsgo-lsp-multi-"));
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          module: "NodeNext",
          moduleResolution: "NodeNext",
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(root, "lib.ts"),
    "export function helper(a: number, b: string): number {\n    return a;\n}\n",
  );
  // `helper` is used but not imported -> exercises auto-import.
  const main = "const result = helper/*|*/;\n";
  writeFileSync(join(root, "main.ts"), main);
  return { root, libText: undefined };
}

async function main() {
  const trace = process.argv.includes("--trace");
  const { root } = createProject();
  console.log(`Project at ${root}`);
  const lib = join(root, "lib.ts");
  const mainFile = join(root, "main.ts");
  const fs = await import("node:fs");

  const check = makeChecker();
  const client = new LspClient({ cwd: root, trace });
  client.start();

  let fatal = null;
  try {
    await client.initialize();

    // Open BOTH files so the server has the whole program in memory.
    client.didOpen(lib, fs.readFileSync(lib, "utf8"));
    const { text, position } = markerPosition(fs.readFileSync(mainFile, "utf8"));
    client.didOpen(mainFile, text);

    // Completion at `helper` should offer the symbol from the other file.
    const comp = await client.completion(mainFile, position);
    const item = completionItems(comp).find((i) => i.label === "helper");
    check(!!item, "auto-import completion offers `helper` from lib.ts");

    // Resolving it should yield the import edit (additionalTextEdits).
    if (item) {
      const resolved = await client.resolveCompletion(item);
      const edits = (resolved.additionalTextEdits || []).map((e) => e.newText);
      check(
        edits.some((t) => /import|helper/.test(t)),
        `resolve adds an import edit (${JSON.stringify(edits)})`,
      );
    }

    // Quick fix: the un-imported reference is also an error with an "Add
    // import" code action.
    const diags = await client.pullDiagnostics(mainFile);
    const actions = await client.codeAction(
      mainFile,
      position,
      position,
      { diagnostics: diags },
    );
    const titles = (actions || []).map((a) => a.title);
    check(
      titles.some((t) => /import/i.test(t)),
      `code action offers an import fix (${JSON.stringify(titles)})`,
    );

    check(!client.crashed, "server did not crash");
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
