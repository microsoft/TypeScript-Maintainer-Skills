import { homedir } from "node:os";
import { resolve } from "node:path";

export interface ResourceLimits {
  wallTimeSeconds: number;
  cpuTimeSeconds: number;
  memoryMb: number;
  outputKb: number;
  fileCount: number;
  totalFileBytes: number;
}

export interface ServerConfig {
  dataRoot: string;
  registryUrl: string;
  fetchTimeoutMs: number;
  maximumFetchBytes: number;
  cloneTimeoutMs: number;
  installTimeoutMs: number;
  maximumRepositoryObjects: number;
  defaultLimits: ResourceLimits;
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const defaults: ServerConfig = {
    dataRoot: resolve(
      process.env.TRIAGE_MCP_DATA_ROOT ??
        resolve(homedir(), ".typescript-triage-mcp"),
    ),
    registryUrl: "https://registry.npmjs.org/",
    fetchTimeoutMs: 30_000,
    maximumFetchBytes: 10 * 1024 * 1024,
    cloneTimeoutMs: 10 * 60_000,
    installTimeoutMs: 10 * 60_000,
    maximumRepositoryObjects: 500_000,
    defaultLimits: {
      wallTimeSeconds: 120,
      cpuTimeSeconds: 120,
      memoryMb: 2048,
      outputKb: 1024,
      fileCount: 100_000,
      totalFileBytes: 1024 * 1024 * 1024,
    },
  };

  return {
    ...defaults,
    ...overrides,
    defaultLimits: {
      ...defaults.defaultLimits,
      ...overrides.defaultLimits,
    },
  };
}
