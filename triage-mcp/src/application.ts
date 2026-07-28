import { mkdir } from "node:fs/promises";
import { AuditLog } from "./audit.js";
import { loadConfig, type ServerConfig } from "./config.js";
import { WorkspaceManager } from "./workspaces.js";
import { GitHubClient } from "./github.js";
import { DependencyService } from "./dependencies.js";
import { CompilerService } from "./compilers.js";
import { RepositoryService } from "./repository.js";
import { LspService } from "./lsp.js";
import { ScenarioService } from "./scenarios.js";
import { BisectService } from "./bisects.js";

export class TriageApplication {
  readonly config: ServerConfig;
  readonly audit: AuditLog;
  readonly workspaces: WorkspaceManager;
  readonly github: GitHubClient;
  readonly dependencies: DependencyService;
  readonly compilers: CompilerService;
  readonly repositories: RepositoryService;
  readonly lsp: LspService;
  readonly scenarios: ScenarioService;
  readonly bisects: BisectService;

  constructor(overrides: Partial<ServerConfig> = {}) {
    this.config = loadConfig(overrides);
    this.audit = new AuditLog(this.config.dataRoot);
    this.workspaces = new WorkspaceManager(
      this.config.dataRoot,
      this.config.defaultLimits,
    );
    this.github = new GitHubClient(this.config);
    this.dependencies = new DependencyService(this.config, this.workspaces);
    this.compilers = new CompilerService(
      this.config,
      this.workspaces,
      this.dependencies,
    );
    this.repositories = new RepositoryService(this.config, this.workspaces);
    this.lsp = new LspService(
      this.config,
      this.workspaces,
      this.compilers,
    );
    this.scenarios = new ScenarioService(
      this.workspaces,
      this.compilers,
    );
    this.bisects = new BisectService(this.compilers, this.scenarios);
  }

  async initialize(): Promise<void> {
    await mkdir(this.config.dataRoot, { recursive: true, mode: 0o700 });
    await Promise.all([
      this.audit.initialize(),
      this.workspaces.initialize(),
    ]);
  }
}
