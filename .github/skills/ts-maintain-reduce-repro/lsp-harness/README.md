# tsgo LSP harness

A small, dependency-free harness for driving the **tsgo** language server
(`tsgo --lsp --stdio`) over LSP/JSON-RPC. Use it to reproduce and inspect
language-service bugs: completions, hover, go-to-definition, references,
diagnostics, and **server crashes / hangs**.

Everything is plain Node.js (ESM, Node 18+). No `npm install` required.

## Files

| File                  | What it is                                                              |
| --------------------- | ----------------------------------------------------------------------- |
| `lsp-client.mjs`      | The reusable LSP client. **Stable — you rarely edit this.**             |
| `helpers.mjs`         | Tiny helpers: cursor markers, completion label extraction, a checker.   |
| `example-scenario.mjs`| Single-file smoke test **and** the template you copy & edit for a bug.  |
| `multifile-scenario.mjs`| Two-file template (cross-file completion + auto-import + quick fix).   |

## Quick start (validate the harness)

```sh
# Resolve tsgo automatically (needs @typescript/native-preview installed),
# or point at a specific build with the TSGO env var:
#   $env:TSGO = "C:\path\to\tsgo.exe"     (PowerShell)
#   export TSGO=/path/to/tsgo             (bash)

node example-scenario.mjs            # runs against a generated demo project
node example-scenario.mjs --trace    # also dumps every LSP message to stderr
```

Expected: `10/10 checks passed`. The demo opens a file, pulls diagnostics,
requests completions on a `Point`, edits the file to introduce a type error,
re-pulls diagnostics, hovers, and asserts the server never crashed.

## Run against a real repro

```sh
node example-scenario.mjs --project <repo-dir> --file src/thing.ts
```

Put a `/*|*/` marker in the file where you want completions; the harness strips
it and uses that position. Then edit the `scenario()` body in your copy of
`example-scenario.mjs` to assert whatever the bug is about.

## Writing your own scenario

```js
import { LspClient } from "./lsp-client.mjs";
import { markerPosition, completionLabels } from "./helpers.mjs";

const client = new LspClient({ cwd: repoDir /*, exe, trace: true */ });
client.start();
await client.initialize();                 // also sends `initialized`

client.didOpen(file, sourceText);          // open a document
const diags = await client.pullDiagnostics(file);   // deterministic diagnostics

const { text, position } = markerPosition(sourceWithMarker);
client.didChange(file, text);              // edit (full-document replace)
const items = await client.completion(file, position);
console.log(completionLabels(items));

await client.shutdown();
```

## What `LspClient` can drive

Convenience methods (all take a file path; positions are 0-based `{line, character}`):

- Lifecycle: `initialize`, `didOpen`, `didChange`, `didClose`, `shutdown`.
- Navigation: `definition`, `typeDefinition`, `implementation`, `references`,
  `documentSymbol`.
- Editing features: `completion` + `resolveCompletion` (auto-imports /
  detail), `codeAction` + `resolveCodeAction` (quick fixes & refactors),
  `signatureHelp`, `hover`, `rename` + `prepareRename`.
- Diagnostics: `pullDiagnostics` (preferred) and `waitForDiagnostics` (push).

**Escape hatch:** any LSP method not wrapped above is one call away —
`await client.request("textDocument/inlayHint", params)`. The convenience
methods are just thin wrappers over `request()`. Use `client.notify(method,
params)` for notifications.

## Probing several positions

Use `markers()` for fourslash-style named markers when a repro touches more
than one spot:

```js
import { markers } from "./helpers.mjs";
const { text, positions } = markers("foo./*a*/;\nbar(/*b*/);");
client.didOpen(file, text);
await client.completion(file, positions.a);
await client.signatureHelp(file, positions.b);
```

`markerPosition(src)` is the single-marker (`/*|*/`) version.

## "Takes too long" bugs

Every request is timed. `client.lastDurationMs` holds the most recent latency,
`client.timings` is the full `{ method, ms }` log, and `client.timed(method,
params)` returns `{ result, ms }` so you can assert on it:

```js
const { ms } = await client.timed("textDocument/completion", params, 30000);
check(ms < 5000, `completion was fast (${Math.round(ms)}ms)`);
```



These are baked into `lsp-client.mjs` so you don't trip over them:

- **Use pull diagnostics.** tsgo advertises a `diagnosticProvider`; request
  `textDocument/diagnostic` (`client.pullDiagnostics`) for deterministic
  results instead of waiting on async `publishDiagnostics` pushes.
- **`didChange` must be incremental.** tsgo declares incremental
  `textDocumentSync` and **ignores** a full (no-`range`) change. The client
  tracks document text and sends a full-*range* replacement, so calling
  `client.didChange(file, newText)` just works — but the doc must be
  `didOpen`'d first.
- **URIs are normalized.** tsgo lower-cases drive letters and percent-encodes
  `:` (`file:///c%3A/...`), so pushed-diagnostic URIs won't byte-match what you
  sent. The client compares URIs case-insensitively (`normalizeUri`).
- **Always answer server→client requests.** `workspace/configuration`,
  `client/registerCapability`, etc. are auto-answered so the server never
  stalls waiting on the client.
- **Open every file the repro touches.** For cross-file bugs (auto-import,
  go-to-definition into another module) `didOpen` each relevant file so the
  server has the whole program in memory — see `multifile-scenario.mjs`. The
  workspace root / `tsconfig.json` is taken from the client `cwd`.
- **Requests are ordered.** tsgo processes requests in receive order and blocks
  until the project is loaded, so a `completion` sent right after `didOpen`
  returns project-aware results — no arbitrary "sleep to let it settle" needed.

## Detecting crashes and hangs

- `client.crashed` is `true` if tsgo exits unexpectedly; `client.exitInfo` has
  the exit code/signal and `client.stderr` has captured stderr.
- Every `request(...)` has a timeout (default 15s) and rejects with a
  `{ timeout: true }` `LspError` if the server hangs — so a hung feature fails
  loudly instead of waiting forever.
- `client.logs` collects `window/logMessage` / `window/showMessage`, which
  often contain a Go panic / stack trace when tsgo misbehaves.
