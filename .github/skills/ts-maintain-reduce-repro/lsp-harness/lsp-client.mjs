// Minimal, dependency-free LSP client for driving `tsgo --lsp --stdio`.
//
// This is the *stable* part of the harness. You normally do NOT need to edit
// this file -- write your test in a scenario file (see example-scenario.mjs)
// and import `LspClient` from here.
//
// It implements just enough of the LSP base protocol (Content-Length framed
// JSON-RPC over stdio) to: initialize a workspace, open/edit documents, request
// language features (completion, hover, definition, references, etc.), collect
// diagnostics, and reliably detect server crashes / hangs.

import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { performance } from "node:perf_hooks";

/**
 * Resolve the path to the tsgo executable.
 * Priority: explicit arg/opt -> TSGO env var -> @typescript/native-preview.
 * @param {string} [explicit]
 * @returns {string}
 */
export function resolveTsgo(explicit) {
  const candidate = explicit || process.env.TSGO;
  if (candidate) return candidate;
  // Ask the installed native-preview package where its exe is.
  const script =
    "import('@typescript/native-preview/lib/getExePath.js')" +
    ".then(m => { process.stdout.write(m.default()); })" +
    ".catch(e => { process.stderr.write(String(e)); process.exit(3); });";
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
  });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  throw new Error(
    "Could not resolve tsgo. Pass { exe } / set TSGO env var, or install " +
      "`@typescript/native-preview` (provides the `tsgo` binary).\n" +
      (r.stderr || ""),
  );
}

/** Convert a filesystem path to a file:// URI string. */
export function uriOf(filePath) {
  return pathToFileURL(filePath).toString();
}

/**
 * Normalize a file URI for comparison. tsgo lower-cases drive letters and
 * percent-encodes `:` (e.g. `file:///c%3A/users/...`), so the URI it publishes
 * does not byte-match the one we send. Lower-casing + decoding makes them
 * compare equal on case-insensitive (Windows) filesystems.
 */
export function normalizeUri(u) {
  try {
    return decodeURIComponent(u).toLowerCase();
  } catch {
    return u.toLowerCase();
  }
}

export class LspError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = "LspError";
    Object.assign(this, extra);
  }
}

export class LspClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.exe] Path to tsgo (defaults to resolveTsgo()).
   * @param {string[]} [opts.args] Args (defaults to ["--lsp", "-stdio"]).
   * @param {string} [opts.cwd] Working directory for the server process.
   * @param {boolean} [opts.trace] Log every message to stderr (very verbose).
   * @param {(d: object) => void} [opts.onDiagnostics] publishDiagnostics hook.
   * @param {(m: object) => void} [opts.onLogMessage] window/logMessage hook.
   */
  constructor(opts = {}) {
    this.exe = opts.exe || resolveTsgo();
    this.args = opts.args || ["--lsp", "-stdio"];
    this.cwd = opts.cwd || process.cwd();
    this.trace = !!opts.trace;
    this.onDiagnostics = opts.onDiagnostics;
    this.onLogMessage = opts.onLogMessage;

    this.proc = null;
    this._nextId = 1;
    this._pending = new Map(); // id -> { resolve, reject, method }
    this._docs = new Map(); // normalized uri -> { version, text }
    this._buf = Buffer.alloc(0);
    this._contentLength = -1;
    this._shuttingDown = false;
    this.stderr = "";
    /** @type {{code:number|null, signal:string|null}|null} */
    this.exitInfo = null;
    /** diagnostics keyed by document uri */
    this.diagnostics = new Map();
    /** server log messages (window/logMessage + window/showMessage) */
    this.logs = [];
    /** per-request latency log: { method, ms } (for "takes too long" bugs) */
    this.timings = [];
    this.lastDurationMs = 0;
  }

  /** Whether the server process has exited (a crash if unexpected). */
  get crashed() {
    return this.exitInfo !== null && !this._shuttingDown;
  }

  start() {
    this.proc = spawn(this.exe, this.args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.on("data", (chunk) => this._onData(chunk));
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
      if (this.trace) process.stderr.write("[tsgo stderr] " + chunk);
    });
    this.proc.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      const err = new LspError(
        `tsgo exited (code=${code}, signal=${signal})` +
          (this.stderr ? `\n--- stderr ---\n${this.stderr}` : ""),
        { code, signal, stderr: this.stderr, crash: !this._shuttingDown },
      );
      for (const [, p] of this._pending) p.reject(err);
      this._pending.clear();
    });
    return this;
  }

  // --- low-level framing ---------------------------------------------------

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    for (;;) {
      if (this._contentLength < 0) {
        const headerEnd = this._buf.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        const header = this._buf.slice(0, headerEnd).toString("ascii");
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) throw new LspError("Missing Content-Length header: " + header);
        this._contentLength = parseInt(m[1], 10);
        this._buf = this._buf.slice(headerEnd + 4);
      }
      if (this._buf.length < this._contentLength) return;
      const body = this._buf.slice(0, this._contentLength).toString("utf8");
      this._buf = this._buf.slice(this._contentLength);
      this._contentLength = -1;
      let msg;
      try {
        msg = JSON.parse(body);
      } catch (e) {
        throw new LspError("Invalid JSON from server: " + body);
      }
      if (this.trace) process.stderr.write("[<= server] " + body + "\n");
      this._dispatch(msg);
    }
  }

  _write(msg) {
    if (!this.proc || this.exitInfo) {
      throw new LspError("Cannot write: tsgo is not running", {
        exitInfo: this.exitInfo,
      });
    }
    const json = JSON.stringify(msg);
    if (this.trace) process.stderr.write("[=> server] " + json + "\n");
    const payload = Buffer.from(json, "utf8");
    this.proc.stdin.write(`Content-Length: ${payload.length}\r\n\r\n`);
    this.proc.stdin.write(payload);
  }

  _dispatch(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      // Response to one of our requests.
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      if (msg.error) {
        p.reject(
          new LspError(`${p.method} failed: ${msg.error.message}`, {
            rpcError: msg.error,
          }),
        );
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined) {
      // Server -> client request. We must reply or the server may stall.
      this._handleServerRequest(msg);
      return;
    }
    if (msg.method !== undefined) {
      // Notification.
      this._handleNotification(msg);
    }
  }

  _handleServerRequest(msg) {
    let result = null;
    switch (msg.method) {
      case "workspace/configuration":
        // One config object per requested item; {} = "use defaults".
        result = (msg.params?.items || []).map(() => ({}));
        break;
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "window/workDoneProgress/create":
        result = null;
        break;
      case "workspace/applyEdit":
        result = { applied: true };
        break;
      default:
        // Reply null to anything else so the server never blocks on us.
        result = null;
        break;
    }
    this._write({ jsonrpc: "2.0", id: msg.id, result });
  }

  _handleNotification(msg) {
    switch (msg.method) {
      case "textDocument/publishDiagnostics": {
        const { uri, diagnostics } = msg.params;
        this.diagnostics.set(normalizeUri(uri), diagnostics);
        this.onDiagnostics?.(msg.params);
        break;
      }
      case "window/logMessage":
      case "window/showMessage":
        this.logs.push(msg.params);
        this.onLogMessage?.(msg.params);
        break;
      default:
        break;
    }
  }

  // --- request / notify ----------------------------------------------------

  /**
   * Send a request and await the response.
   * @param {string} method
   * @param {any} [params]
   * @param {number} [timeoutMs=15000] Reject if no response in time (hang detection).
   */
  request(method, params, timeoutMs = 15000) {
    const id = this._nextId++;
    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(
          new LspError(`Timed out after ${timeoutMs}ms waiting for ${method}`, {
            timeout: true,
            method,
          }),
        );
      }, timeoutMs);
      this._pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          this.lastDurationMs = performance.now() - startedAt;
          this.timings.push({ method, ms: this.lastDurationMs });
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this._write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /**
   * Like request(), but resolves to { result, ms } so you can assert on
   * latency for "takes too long" (>5s) language-service bugs.
   */
  async timed(method, params, timeoutMs = 30000) {
    const result = await this.request(method, params, timeoutMs);
    return { result, ms: this.lastDurationMs };
  }

  notify(method, params) {
    this._write({ jsonrpc: "2.0", method, params });
  }

  // --- high-level LSP convenience -----------------------------------------

  /**
   * Full initialize handshake.
   * @param {object} [opts]
   * @param {string} [opts.rootPath] Workspace root (filesystem path).
   * @param {object} [opts.capabilities] Override client capabilities.
   * @param {object} [opts.initializationOptions]
   */
  async initialize(opts = {}) {
    const rootPath = opts.rootPath || this.cwd;
    const rootUri = uriOf(rootPath);
    const params = {
      processId: process.pid,
      clientInfo: { name: "ts-reduce-repro-lsp-harness", version: "1.0.0" },
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: "workspace" }],
      initializationOptions: opts.initializationOptions,
      capabilities: opts.capabilities || defaultCapabilities(),
    };
    const result = await this.request("initialize", params);
    this.serverCapabilities = result?.capabilities;
    this.notify("initialized", {});
    return result;
  }

  didOpen(filePath, text, languageId = inferLanguageId(filePath)) {
    const uri = uriOf(filePath);
    this._docs.set(normalizeUri(uri), { version: 1, text });
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
  }

  /**
   * Replace the whole document. tsgo declares *incremental* sync and ignores a
   * no-range (full) change, so we send a single change spanning the entire
   * previous content. Requires the doc to have been didOpen'd first.
   */
  didChange(filePath, text, version) {
    const uri = uriOf(filePath);
    const key = normalizeUri(uri);
    const prev = this._docs.get(key);
    const oldText = prev?.text ?? "";
    const nextVersion = version ?? (prev ? prev.version + 1 : 2);
    this._docs.set(key, { version: nextVersion, text });
    this.notify("textDocument/didChange", {
      textDocument: { uri, version: nextVersion },
      contentChanges: [{ range: fullRange(oldText), text }],
    });
  }

  didClose(filePath) {
    this.notify("textDocument/didClose", {
      textDocument: { uri: uriOf(filePath) },
    });
  }

  completion(filePath, position, context) {
    return this.request("textDocument/completion", {
      textDocument: { uri: uriOf(filePath) },
      position,
      context: context || { triggerKind: 1 /* Invoked */ },
    });
  }

  hover(filePath, position) {
    return this.request("textDocument/hover", {
      textDocument: { uri: uriOf(filePath) },
      position,
    });
  }

  definition(filePath, position) {
    return this.request("textDocument/definition", {
      textDocument: { uri: uriOf(filePath) },
      position,
    });
  }

  references(filePath, position, includeDeclaration = true) {
    return this.request("textDocument/references", {
      textDocument: { uri: uriOf(filePath) },
      position,
      context: { includeDeclaration },
    });
  }

  typeDefinition(filePath, position) {
    return this.request("textDocument/typeDefinition", {
      textDocument: { uri: uriOf(filePath) },
      position,
    });
  }

  implementation(filePath, position) {
    return this.request("textDocument/implementation", {
      textDocument: { uri: uriOf(filePath) },
      position,
    });
  }

  documentSymbol(filePath) {
    return this.request("textDocument/documentSymbol", {
      textDocument: { uri: uriOf(filePath) },
    });
  }

  signatureHelp(filePath, position, context) {
    return this.request("textDocument/signatureHelp", {
      textDocument: { uri: uriOf(filePath) },
      position,
      context: context || { triggerKind: 1 /* Invoked */, isRetrigger: false },
    });
  }

  /**
   * Resolve extra detail for a completion item (documentation, and crucially
   * the auto-import additionalTextEdits). Many completion bugs only show up
   * after resolve, so reduce auto-import / detail repros with this.
   */
  resolveCompletion(item) {
    return this.request("completionItem/resolve", item);
  }

  /**
   * Request code actions (quick fixes, refactors) for a range. Pass the
   * diagnostics that apply to the range in `context.diagnostics` to get the
   * matching quick fixes (e.g. from pullDiagnostics()).
   * @param {{line:number,character:number}} start
   * @param {{line:number,character:number}} [end] defaults to start
   */
  codeAction(filePath, start, end = start, context = {}) {
    return this.request("textDocument/codeAction", {
      textDocument: { uri: uriOf(filePath) },
      range: { start, end },
      context: { diagnostics: [], ...context },
    });
  }

  /** Resolve a lazily-computed code action's `edit`. */
  resolveCodeAction(action) {
    return this.request("codeAction/resolve", action);
  }

  prepareRename(filePath, position) {
    return this.request("textDocument/prepareRename", {
      textDocument: { uri: uriOf(filePath) },
      position,
    });
  }

  rename(filePath, position, newName) {
    return this.request("textDocument/rename", {
      textDocument: { uri: uriOf(filePath) },
      position,
      newName,
    });
  }

  /**
   * Pull diagnostics synchronously via `textDocument/diagnostic`. This is the
   * deterministic way to get diagnostics from tsgo (it advertises a
   * diagnosticProvider). Returns the `items` array of the full report.
   */
  async pullDiagnostics(filePath, timeoutMs = 15000) {
    const report = await this.request(
      "textDocument/diagnostic",
      { textDocument: { uri: uriOf(filePath) } },
      timeoutMs,
    );
    // RelatedFullDocumentDiagnosticReport -> { kind: "full", items: [...] }
    return report?.items || [];
  }

  /**
   * Wait for a *pushed* diagnostics notification for a uri (tsgo also pushes
   * publishDiagnostics async). Resolves with the diagnostics array, or the last
   * known value (or []) after the timeout. Prefer pullDiagnostics() for
   * determinism; use this when specifically testing push behavior.
   *
   * @param {object} [opts]
   * @param {boolean} [opts.fresh] Ignore any cached value and wait for the next push.
   */
  async waitForDiagnostics(filePath, timeoutMs = 8000, opts = {}) {
    const key = normalizeUri(uriOf(filePath));
    if (!opts.fresh && this.diagnostics.has(key)) return this.diagnostics.get(key);
    return new Promise((resolve) => {
      const prev = this.onDiagnostics;
      const timer = setTimeout(() => {
        this.onDiagnostics = prev;
        resolve(this.diagnostics.get(key) || []);
      }, timeoutMs);
      this.onDiagnostics = (params) => {
        prev?.(params);
        if (normalizeUri(params.uri) === key) {
          clearTimeout(timer);
          this.onDiagnostics = prev;
          resolve(params.diagnostics);
        }
      };
    });
  }

  async shutdown() {
    this._shuttingDown = true;
    try {
      if (!this.exitInfo) {
        await this.request("shutdown", null, 5000);
        this.notify("exit");
      }
    } catch {
      // ignore -- we're tearing down
    }
    if (this.proc && !this.exitInfo) {
      const exited = once(this.proc, "exit");
      const t = setTimeout(() => this.proc.kill("SIGKILL"), 2000);
      await exited;
      clearTimeout(t);
    }
  }
}

export function defaultCapabilities() {
  return {
    textDocument: {
      synchronization: { didSave: true, dynamicRegistration: true },
      completion: {
        dynamicRegistration: true,
        completionItem: {
          snippetSupport: true,
          documentationFormat: ["markdown", "plaintext"],
          insertReplaceSupport: true,
          labelDetailsSupport: true,
        },
        completionItemKind: {
          valueSet: Array.from({ length: 25 }, (_, i) => i + 1),
        },
        contextSupport: true,
      },
      hover: { contentFormat: ["markdown", "plaintext"] },
      definition: { linkSupport: true },
      references: {},
      publishDiagnostics: { relatedInformation: true },
    },
    workspace: {
      workspaceFolders: true,
      configuration: true,
      didChangeConfiguration: { dynamicRegistration: true },
    },
    window: { workDoneProgress: true },
  };
}

function inferLanguageId(filePath) {
  if (/\.tsx$/.test(filePath)) return "typescriptreact";
  if (/\.jsx$/.test(filePath)) return "javascriptreact";
  if (/\.jsx?$/.test(filePath)) return "javascript";
  return "typescript";
}

/** LSP range covering an entire text buffer (for full-document replacement). */
function fullRange(text) {
  const lines = text.split("\n");
  const lastLine = lines.length - 1;
  return {
    start: { line: 0, character: 0 },
    end: { line: lastLine, character: lines[lastLine].length },
  };
}
