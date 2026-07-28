# TypeScript Triage MCP

A local, stdio MCP server for gathering reproducible evidence about TypeScript
issues. Issue ingestion accepts canonical issue URLs from any public GitHub
repository after checking repository visibility. The server is the security boundary: callers
receive opaque IDs and structured operations, never host paths, shell strings,
or raw command arguments.

## Requirements and setup

- Node.js 20.18.1 or newer
- Git available on `PATH`
- Windows or Linux

```sh
npm ci
npm run build
npm test
node dist/src/index.js
```

Example MCP configuration:

```json
{
  "servers": {
    "typescript-triage": {
      "command": "node",
      "args": ["C:\\path\\to\\triage-mcp\\dist\\src\\index.js"],
      "env": {
        "TRIAGE_MCP_DATA_ROOT": "C:\\path\\to\\managed-data"
      }
    }
  }
}
```

`GITHUB_TOKEN` or `GH_TOKEN` is optional and is used only for GitHub API reads.
It is not inherited by child processes.

## V1 tools

- GitHub: `read_issue`, `search_issues`, `find_duplicate_candidates`,
  `read_github_source`
- Network: `fetch_resource`
- Workspaces: `create_workspace`, `write_file`, `read_file`, `list_files`
- Acquisition: `clone_repository`, `install_dependencies`, `acquire_compiler`
- Execution: `run_compiler`
- Language service: `start_lsp`, `lsp_request`, `apply_lsp_edit`, `stop_lsp`
- Comparison and export: `create_scenario`, `compare_versions`,
  `start_bisect`, `run_bisect_step`, `mark_bisect_step`,
  `export_reproduction`
- Evidence: `get_audit_record`

`lsp_request` supports diagnostics, hover, completion, definition, references,
rename, document symbols, and formatting through a fixed TypeScript
language-service harness. It is deliberately not an arbitrary LSP transport.

## Architecture and controls

- `application.ts` wires independent GitHub, workspace, dependency, compiler,
  LSP, scenario, repository, and audit services.
- Workspaces and artifacts live under a server-managed root. IDs contain no
  paths. Relative paths are normalized and checked lexically and through
  `realpath`; traversal, drive/device syntax, alternate data streams, and
  symlink escapes are rejected. The workspace-root `.triage` tree is reserved
  for token-gated server internals and is excluded from public writes, reads,
  listings, compiler inputs/outputs, and exports. File-count and byte quotas
  are enforced.
- Allowlisted fetches require HTTPS, reject credentials and custom ports,
  validate every redirect, validate both preflight and connection-time DNS
  results against private/reserved ranges, enforce MIME/SHA-256/size/time
  policy, and request identity encoding. Unexpected compressed responses are
  rejected.
- Processes use `spawn` with `shell: false`, fixed executables, constructed
  argument arrays, a small environment allowlist, no ambient tokens or proxy
  settings, bounded combined output, and process-tree termination on timeout.
- Git accepts credential-free `https://github.com/owner/repository` URLs only.
  Hooks, submodules, LFS, local/ext transports, prompts, redirects, and checked
  out symlinks are disabled or rejected. Clone time, workspace quota, and Git
  object count are bounded.
- npm 10 and Yarn 4 are bundled and invoked directly. Lifecycle/build scripts
  are disabled, project npm/Yarn configuration is hidden, and Yarn discovers a
  unique server-created configuration outside the caller-writable project.
  The registry is forced to `https://registry.npmjs.org/`; dependency
  declarations and recursive npm/Yarn lockfile locators are rejected unless
  they use supported npm registry forms. Workspaces are rejected, installed
  symlinks must remain contained, and post-install quota failures remove newly
  created install/cache/lock artifacts. Exact installed versions plus lockfile
  integrity/checksum evidence are returned. Installed `node_modules` trees are
  immutable through the server API.
- Compiler versions and mutable tags are resolved through npm metadata to an
  exact package version and integrity. `run_compiler` exposes selected compiler
  options rather than argv. File arguments are made option-safe. Project
  configs reject `extends`, references, plugins, unsafe paths, and output
  escapes, including the reserved internal tree. Before execution, a no-emit
  file-list preflight rejects resolved sources outside the workspace and the
  acquired compiler installation. Compiler-installation changes are detected;
  a changed installation is discarded. Emitted/changed files are reported
  with hashes.
- Release and nightly bisection builds an immutable, SemVer-ordered candidate
  set from official `typescript` registry metadata. It verifies both endpoints
  by running the scenario, executes one midpoint at a time, requires an
  explicit good/bad/inconclusive mark, and preserves concise evidence without
  accepting caller-provided version lists or URLs.
- LSP edits preflight every file, hash, range, and final byte count before the
  first write, then best-effort roll back earlier writes if a later write
  fails. LSP root discovery excludes every `node_modules` directory.
- Every public operation writes a bounded JSONL audit record containing the
  request, outcome, evidence summary, duration, and opaque audit ID.
  `get_audit_record` returns the requested record in a `record` field and its
  own retrieval audit ID in the normal top-level envelope.

## Guarantees and limitations

This is a coherent local security boundary, not a VM or container.

- Wall-clock timeout and output limits are enforced by killing the process
  tree. Workspace quotas are enforced before server writes and after
  acquisition.
- CPU time, native-process memory, process count, and live disk consumption are
  not hard-limited by V1. Older JavaScript `tsc` processes receive a best-effort
  Node heap limit. Limits reported by tools state their enforcement level.
- There is no OS-level network namespace or general egress firewall.
  Compiler/LSP children receive no credentials or proxy configuration and
  expose no user-controlled executable surface. npm/Yarn inputs, lockfiles, and
  discovered configuration are constrained to the public npm registry before
  invocation, but this is application-level validation, not OS-level network
  enforcement. Git is restricted to GitHub and performs public-DNS validation;
  external programs cannot use the fetcher's connection-pinning hook.
- Repository byte limits are enforced by the post-clone workspace quota, so a
  clone can consume transient disk before rejection. Git object count and wall
  time are checked.
- Package installation trusts the official npm registry and bundled package
  managers to unpack packages safely. Package code, lifecycle scripts, package
  binaries, and project/user/global Yarn plugins are not loaded or run during
  installation.
- Core LSP requests require a classic TypeScript package that contains
  `lib/typescript.js` (for example TypeScript 5.9). TypeScript 7 packages without
  that API and `tsgo` return an explicit unsupported error for LSP, while their
  compilers still run.
- V1 comparison supports compile scenarios across exact releases and
  `nightly:YYYY-MM-DD` entries. Automated release and nightly bisection is
  supported for classic TypeScript npm versions. Commit bisection returns an
  explicit unsupported error because source-commit compiler acquisition and
  execution remain outside V1. Build/watch scenarios, `every-ts`, compiler-API
  harnesses, containing-PR lookup, and automated reduction are not
  implemented.
- `tsconfig` inheritance and project references are rejected in V1 rather than
  risking reads outside the managed root.
- GitHub issue comments and timeline events are capped at the first 100.
  Timeline API failures are returned as an explicit limitation while retaining
  issue and comment evidence.
- Reproduction artifacts are persisted under the managed root and referenced
  by opaque artifact ID. Emitted JavaScript is never executed.

The security-focused tests cover traversal, reserved internal paths, symlink
escape, URL/IP policy, literal argv handling, process-tree timeout killing,
quota rollback, recursive unsafe dependency sources, lifecycle/config/plugin
suppression, npm and Yarn installation, compiler output/source containment,
real `tsc` and `tsgo` execution, atomic language-service edits, and MCP
negotiation/auditing. Bisect tests cover SemVer candidate ordering, endpoint
validation, inconclusive steps, max-step exhaustion, and the MCP tool surface.
