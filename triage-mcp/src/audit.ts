import { mkdir, readFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createOpaqueId } from "./ids.js";
import { errorMessage } from "./errors.js";
import { redactText } from "./redaction.js";

export interface AuditRecord {
  auditId: string;
  timestamp: string;
  tool: string;
  request: unknown;
  outcome: "success" | "error";
  evidence: unknown;
  durationMs: number;
}

function sanitizeForAudit(
  value: unknown,
  redactions: readonly string[],
  depth = 0,
): unknown {
  if (depth > 5) return "[depth-limited]";
  if (typeof value === "string") {
    const redacted = redactText(value, redactions);
    return redacted.length > 2_000 ? `${redacted.slice(0, 2_000)}…` : redacted;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 100)
      .map((item) => sanitizeForAudit(item, redactions, depth + 1));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 100)
        .map(([key, item]) => [
          key,
          /token|password|secret|authorization/iu.test(key)
            ? "[redacted]"
            : sanitizeForAudit(item, redactions, depth + 1),
        ]),
    );
  }
  return value;
}

export class AuditLog {
  readonly #directory: string;
  readonly #file: string;
  readonly #redactions: string[];
  readonly #records = new Map<string, AuditRecord>();

  constructor(dataRoot: string) {
    this.#directory = join(dataRoot, "audit");
    this.#file = join(this.#directory, "audit.jsonl");
    this.#redactions = [dataRoot, process.cwd()];
  }

  async initialize(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
  }

  async run<T>(
    tool: string,
    request: unknown,
    operation: () => Promise<T>,
    summarize: (result: T) => unknown = (result) => result,
  ): Promise<T & { auditId: string }> {
    const auditId = createOpaqueId("audit");
    const started = Date.now();
    try {
      const result = await operation();
      await this.#write({
        auditId,
        timestamp: new Date().toISOString(),
        tool,
        request: sanitizeForAudit(request, this.#redactions),
        outcome: "success",
        evidence: sanitizeForAudit(summarize(result), this.#redactions),
        durationMs: Date.now() - started,
      });
      return Object.assign(result as object, { auditId }) as T & {
        auditId: string;
      };
    } catch (error) {
      await this.#write({
        auditId,
        timestamp: new Date().toISOString(),
        tool,
        request: sanitizeForAudit(request, this.#redactions),
        outcome: "error",
        evidence: sanitizeForAudit({
          message: errorMessage(error),
          code:
            error && typeof error === "object" && "code" in error
              ? String(error.code)
              : "INTERNAL_ERROR",
        }, this.#redactions),
        durationMs: Date.now() - started,
      });
      if (error && typeof error === "object") {
        Object.assign(error, { auditId });
      }
      throw error;
    }
  }

  get(auditId: string): AuditRecord | undefined {
    return this.#records.get(auditId);
  }

  async readPersisted(auditId: string): Promise<AuditRecord | undefined> {
    const inMemory = this.get(auditId);
    if (inMemory) return inMemory;
    let text: string;
    try {
      text = await readFile(this.#file, "utf8");
    } catch {
      return undefined;
    }
    for (const line of text.split(/\r?\n/u).reverse()) {
      if (!line) continue;
      const record = JSON.parse(line) as AuditRecord;
      if (record.auditId === auditId) return record;
    }
    return undefined;
  }

  async #write(record: AuditRecord): Promise<void> {
    this.#records.set(record.auditId, record);
    await appendFile(this.#file, `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
}
