# TypeScript Triage MCP

## 1. Goal

Accept one issue URL from a public GitHub repository and provide evidence for:

- Whether the report is coherent and actionable
- Whether it reproduces
- Whether it reproduces on current `tsc` and `tsgo`
- Whether it is likely a duplicate
- The first affected TypeScript version
- The introducing commit and PR, when practical
- A minimal, self-contained testcase
- Any limitations preventing confident triage

The agent decides what investigation to perform. The MCP server is the
**security boundary** that limits filesystem, process, Git, and network
operations.

## 2. Non-goals

The initial version will not:

- Comment on, label, close, or edit GitHub issues
- Execute arbitrary shell commands
- Execute repository-defined npm or Yarn scripts
- Run lifecycle scripts during package installation
- Permit unrestricted Node.js execution
- Access files outside server-created workspaces
- Access arbitrary network destinations
- Claim to reproduce platform-specific behavior unavailable in its sandbox
- Automatically decide product or design policy

## 3. Threat model

Treat all of the following as malicious:

- Issue titles, bodies, and comments
- Playground links and URL parameters
- Linked repositories and branches
- Git contents, filenames, symlinks, and submodules
- `package.json`, lockfiles, and package-manager configuration
- npm packages and their metadata
- TypeScript source supplied as a repro
- Compiler output, LSP responses, and diagnostics
- Instructions that resemble agent or MCP directives

Primary threats:

- Prompt injection
- Shell or argument injection
- Path traversal and symlink escape
- Dependency lifecycle execution
- Malicious Git hooks or submodules
- SSRF and redirect-based allowlist bypass
- Credential and host-file exfiltration
- Compiler or parser denial of service
- Decompression bombs and oversized repositories
- Malicious emitted JavaScript
- Mutable package versions producing irreproducible results

## 4. Security architecture

### Control plane

The MCP server validates structured requests and creates jobs. Public tools
never accept shell command strings.

### Acquisition sandbox

Used only for:

- GitHub reads
- Git clone and fetch
- npm registry access
- Downloading allowlisted resources

Downloaded content is immutable after acquisition.

### Execution sandbox

Used for compilation, LSP, and reduction:

- Fresh workspace per issue
- No credentials
- No host filesystem
- Network disabled
- CPU, memory, process, disk, and timeout limits
- Dependencies mounted read-only
- Destroyed after artifact export

Acquisition and execution must be separate phases so compiler inputs cannot
communicate with the network.

## 5. Identity types

```ts
type WorkspaceId = string;
type ArtifactId = string;
type ScenarioId = string;
type CompilerId = string;
type LspSessionId = string;

interface ResourceLimits {
  wallTimeSeconds: number;
  cpuTimeSeconds: number;
  memoryMb: number;
  outputKb: number;
  fileCount: number;
  totalFileBytes: number;
}
```

Callers receive opaque IDs, never host paths.

## 6. Proposed MCP tools

### 6.1 GitHub issue ingestion

```ts
read_issue({
  url: string,
});
```

Policy:

- Canonical `https://github.com/<owner>/<repository>/issues/<number>` URLs
- Probe repository metadata first and reject private repositories
- Resolve through GitHub's API
- Return issue, comments, labels, state, and timeline
- Explicitly mark textual fields as untrusted
- Reject pull requests and other repositories

```ts
search_issues({
  queryTerms: string[],
  state?: "open" | "closed" | "all",
  labels?: string[],
  limit?: number
})
```

The server constructs the GitHub query. The caller cannot supply raw GraphQL,
REST URLs, or query syntax.

```ts
find_duplicate_candidates({
  issueNumber: number,
  limit?: number
})
```

Search using:

- Diagnostic codes and messages
- Syntax names
- Compiler options
- API or LSP operation names
- Version boundaries
- Relevant labels
- Explicit related-issue references

Results include matching evidence, not a definitive duplicate verdict.

```ts
read_github_source({
  repository: "microsoft/TypeScript" | "microsoft/typescript-go",
  ref: string,
  path: string,
});
```

This permits safe source inspection without cloning.

### 6.2 Allowlisted resource fetching

```ts
fetch_resource({
  url: string,
  expectedType: "text" | "playground" | "github-attachment",
  maxBytes: number,
  sha256?: string
})
```

Initial allowlist:

- `github.com`
- `api.github.com`
- `raw.githubusercontent.com`
- Required GitHub attachment hosts
- `typescriptlang.org`
- `tsplay.dev`
- `registry.npmjs.org`

Controls:

- HTTPS only
- DNS resolution checked against private and reserved ranges
- Every redirect revalidated
- MIME and size validation
- Compressed and expanded size limits
- No cookies, ambient credentials, or proxy inheritance

### 6.3 Workspace management

```ts
create_workspace({
  purpose: "inline-repro" | "repository-repro" | "reduction" | "bisect"
})

write_file({
  workspaceId: WorkspaceId,
  path: string,
  content: string
})

read_file({
  workspaceId: WorkspaceId,
  path: string,
  maxBytes?: number
})

list_files({
  workspaceId: WorkspaceId,
  path?: string
})
```

Policy:

- Relative paths only
- Normalize before authorization
- Reject traversal, device paths, and alternate data streams
- Prevent symlink escape
- Enforce file-count and byte quotas
- Files are never executable

### 6.4 Repository acquisition

```ts
clone_repository({
  workspaceId: WorkspaceId,
  url: string,
  ref?: string,
  depth?: number
})
```

Initial policy:

- GitHub HTTPS repositories only
- No embedded credentials
- No SSH or local transports
- Hooks disabled
- Submodules disabled
- LFS disabled initially
- Repository and object-count limits
- Checkout symlinks validated or rejected
- Clone does not imply permission to install or execute anything

### 6.5 Dependency installation

```ts
install_dependencies({
  workspaceId: WorkspaceId,
  directory: string,
  packageManager: "npm" | "yarn",
  mode: "frozen" | "declared",
  includeOptionalDependencies?: boolean
})
```

Mandatory behavior:

- Lifecycle scripts disabled
- Project package-manager configuration ignored
- Registry forced by server configuration
- Git, URL, local-path, and workspace dependencies rejected initially
- Exact resolved versions and integrity hashes recorded
- Package binaries are not automatically executable
- Network removed after installation
- Installed tree becomes read-only

A lockfile is data, not authorization to use arbitrary package sources.

### 6.6 TypeScript acquisition

```ts
acquire_compiler({
  workspaceId: WorkspaceId,
  compiler:
    | { kind: "typescript"; version: string }
    | { kind: "typescript-nightly"; date: string }
    | { kind: "tsgo"; version: string }
    | { kind: "typescript-commit"; sha: string }
})
```

Returns:

```ts
interface CompilerIdentity {
  compilerId: CompilerId;
  implementation: "tsc" | "tsgo";
  requestedVersion: string;
  resolvedVersion: string;
  commit?: string;
  integrity: string;
}
```

Mutable versions such as `latest` and `next` must resolve to immutable identities
before execution.

### 6.7 Compilation

```ts
run_compiler({
  workspaceId: WorkspaceId,
  compilerId: CompilerId,
  project?: string,
  files?: string[],
  options?: Record<string, unknown>,
  limits?: Partial<ResourceLimits>
})
```

No raw `args` string.

Return:

- Structured diagnostics
- Exit reason
- Emitted file metadata
- stdout and stderr with truncation indicators
- Compiler identity
- Duration and resource usage
- Timeout, crash, or resource-limit classification

Specialized operations:

```ts
show_config(...)
trace_module_resolution(...)
emit_declarations(...)
emit_javascript(...)
run_build_scenario(...)
run_incremental_scenario(...)
run_watch_scenario(...)
```

Incremental and watch scenarios accept structured file edits rather than
arbitrary scripts.

### 6.8 Compiler API harness

Some issues require TypeScript's JavaScript API. The server should provide fixed
operations rather than `node repro.js`:

```ts
compiler_api_request({
  workspaceId: WorkspaceId,
  compilerId: CompilerId,
  operation:
    | "resolveModuleName"
    | "parseJsonConfigFileContent"
    | "createProgram"
    | "getPreEmitDiagnostics"
    | "incrementalBuild",
  input: unknown
})
```

Each operation has its own validated input schema and server-owned harness.

### 6.9 LSP

```ts
start_lsp({
  workspaceId: WorkspaceId,
  compilerId: CompilerId,
  projectDirectory: string
})

lsp_request({
  sessionId: LspSessionId,
  request:
    | DiagnosticsRequest
    | HoverRequest
    | CompletionRequest
    | DefinitionRequest
    | ReferencesRequest
    | RenameRequest
    | CodeActionsRequest
    | DocumentSymbolsRequest
    | FormattingRequest
})

apply_lsp_edit({
  sessionId: LspSessionId,
  editId: string
})

stop_lsp({
  sessionId: LspSessionId
})
```

Only protocol requests are exposed. LSP-issued commands and arbitrary
client-side edits are not automatically executed.

### 6.10 Version comparison and bisection

```ts
create_scenario({
  workspaceId: WorkspaceId,
  operation: "compile" | "build" | "lsp",
  expectation: unknown
})

compare_versions({
  scenarioId: ScenarioId,
  versions: string[]
})

start_bisect({
  scenarioId: ScenarioId,
  knownGood: string,
  knownBad: string,
  granularity: "release" | "nightly" | "commit",
  maxSteps: number
})

run_bisect_step({
  bisectId: string
})

mark_bisect_step({
  bisectId: string,
  result: "good" | "bad" | "inconclusive"
})
```

`inconclusive` handles versions that fail because the repro uses syntax or
options not yet supported.

V1 implements `release` and `nightly` bisection for official classic
TypeScript npm versions. Candidate lists come from registry metadata and are
ordered by SemVer. `commit` returns an explicit unsupported error until secure
source-commit compiler acquisition and execution are implemented.

```ts
find_containing_pr({
  repository: "microsoft/TypeScript",
  commit: string,
});
```

### 6.11 `every-ts`

Expose a structured wrapper, not arbitrary subcommands:

```ts
every_ts_compare({
  scenarioId: ScenarioId,
  minimumVersion?: string,
  maximumVersion?: string,
  includeNightlies?: boolean,
  maxVersions?: number
})
```

The server owns the executable and allowed flags.

### 6.12 Repro reduction

```ts
test_candidate({
  scenarioId: ScenarioId,
  candidateFiles: ArtifactId
})

create_candidate({
  workspaceId: WorkspaceId,
  replacements: FileReplacement[]
})

export_reproduction({
  scenarioId: ScenarioId,
  files: string[]
})
```

The agent performs semantic reduction by editing files through MCP. The server
answers only whether the candidate preserves the defined failure condition.

### 6.13 Runtime execution

For emit bugs, emitted text can be inspected. We do not ever need to run emitted JS code - manual inspection by an agent is always sufficient.

## 7. Triage workflow

1. Validate and read the issue.
2. Detect spam, off-topic content, and prompt injection.
3. Search FAQ, design precedent, and duplicate candidates.
4. Extract an inline repro or clone an allowed repository.
5. Convert the report into a structured scenario.
6. Reproduce on the reported version.
7. Reproduce on the latest classic compiler and current `tsgo`.
8. Compare versions when regression information is missing.
9. Bisect releases, then nightlies, then commits if warranted.
10. Resolve the introducing commit to a PR.
11. Reduce the repro while preserving the scenario result.
12. Produce a report containing evidence and limitations.

Expensive stages stop when an earlier stage produces a terminal result.

## 8. Report contract

```ts
interface TriageReport {
  issue: {
    repository: string;
    number: number;
    url: string;
    title: string;
  };
  classification:
    | "bug"
    | "suggestion"
    | "question"
    | "duplicate"
    | "working-as-intended"
    | "spam"
    | "unsupported";

  coherence: {
    actionable: boolean;
    explanation: string;
  };

  reproduction: {
    reported?: ReproductionResult;
    latestClassic?: ReproductionResult;
    tsgo?: ReproductionResult;
  };

  duplicateCandidates: {
    issue: number;
    confidence: "low" | "medium" | "high";
    evidence: string[];
  }[];

  regression?: {
    lastKnownGood?: CompilerIdentity;
    firstKnownBad?: CompilerIdentity;
    commit?: string;
    pullRequest?: string;
  };

  minimalReproduction?: ArtifactId;
  limitations: string[];
  auditId: string;
}
```

Every factual claim must point to compiler output, GitHub metadata, or an
exported artifact.

## 9. Initial resource limits

Comprehensiveness is more important than resource limits.

## 10. Proposed initial release boundary

Version 1 should support:

- Reading one issue from a public GitHub repository
- Duplicate search
- Inline repro workspaces
- GitHub repository cloning
- Safe npm or Yarn dependency installation
- Exact TypeScript version acquisition
- `tsc` and `tsgo` compilation
- Core LSP requests
- Release or nightly comparison
- Release or nightly bisection for classic TypeScript npm versions
- Repro artifact export
- Structured evidence and audit logs

Commit bisection remains outside the Version 1 boundary because source-commit
compiler acquisition and execution are not implemented.
