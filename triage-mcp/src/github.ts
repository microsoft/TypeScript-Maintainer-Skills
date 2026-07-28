import { assertCondition, TriageError } from "./errors.js";
import { safeFetch } from "./security/network.js";
import type { ServerConfig } from "./config.js";

interface GitHubIssue {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: string;
  labels: Array<{ name?: string }>;
  user: { login?: string };
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
  comments: number;
}

interface GitHubComment {
  id: number;
  user: { login?: string };
  body: string | null;
  created_at: string;
  updated_at: string;
}

interface GitHubSearchResponse {
  total_count: number;
  incomplete_results: boolean;
  items: GitHubIssue[];
}

interface GitHubRepository {
  full_name: string;
  private: boolean;
  visibility: string;
}

export interface GitHubIssueIdentity {
  owner: string;
  repository: string;
  issueNumber: number;
}

export function parseIssueUrl(input: string): GitHubIssueIdentity {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TriageError("INVALID_ISSUE_URL", "Issue URL is invalid");
  }
  assertCondition(
    url.protocol === "https:" &&
      url.hostname.toLowerCase() === "github.com" &&
      url.search === "" &&
      url.hash === "" &&
      url.username === "" &&
      url.password === "" &&
      url.port === "",
    "INVALID_ISSUE_URL",
    "Only canonical HTTPS GitHub issue URLs are accepted",
  );
  const match =
    /^\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})\/issues\/([1-9]\d*)\/?$/u.exec(
      url.pathname,
    );
  assertCondition(
    match && match[2] !== "." && match[2] !== "..",
    "INVALID_ISSUE_URL",
    "A canonical GitHub owner, repository, and issue number are required",
  );
  const owner = match[1];
  const repository = match[2];
  const issueNumber = match[3];
  assertCondition(
    owner && repository && issueNumber,
    "INVALID_ISSUE_URL",
    "A canonical GitHub owner, repository, and issue number are required",
  );
  return {
    owner,
    repository,
    issueNumber: Number(issueNumber),
  };
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

function parseJson<T>(bytes: Uint8Array): T {
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as T;
}

export class GitHubClient {
  readonly #config: ServerConfig;

  constructor(config: ServerConfig) {
    this.#config = config;
  }

  async #api<T>(url: string): Promise<T> {
    const result = await safeFetch(url, {
      expectedType: "text",
      maxBytes: Math.min(this.#config.maximumFetchBytes, 10 * 1024 * 1024),
      absoluteMaxBytes: this.#config.maximumFetchBytes,
      timeoutMs: this.#config.fetchTimeoutMs,
      headers: githubHeaders(),
    });
    return parseJson<T>(result.bytes);
  }

  parseIssueUrl(input: string): GitHubIssueIdentity {
    return parseIssueUrl(input);
  }

  async readIssue(url: string): Promise<object> {
    const { owner, repository, issueNumber } = this.parseIssueUrl(url);
    const repositoryPath = `${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;
    const repositoryMetadata = await this.#api<GitHubRepository>(
      `https://api.github.com/repos/${repositoryPath}`,
    );
    assertCondition(
      repositoryMetadata.private === false &&
        repositoryMetadata.visibility === "public",
      "PRIVATE_REPOSITORY_REJECTED",
      "Only issues from public GitHub repositories can be read",
    );
    const issue = await this.#api<GitHubIssue>(
      `https://api.github.com/repos/${repositoryPath}/issues/${issueNumber}`,
    );
    assertCondition(
      !issue.pull_request,
      "PULL_REQUEST_REJECTED",
      "The requested number is a pull request, not an issue",
    );
    const comments = await this.#api<GitHubComment[]>(
      `https://api.github.com/repos/${repositoryPath}/issues/${issueNumber}/comments?per_page=100`,
    );
    const timelineResult = await this.#api<unknown[]>(
      `https://api.github.com/repos/${repositoryPath}/issues/${issueNumber}/timeline?per_page=100`,
    ).then(
      (timeline) => ({ timeline, unavailable: false }),
      () => ({ timeline: [] as unknown[], unavailable: true }),
    );
    const limitations: string[] = [];
    if (comments.length === 100 || timelineResult.timeline.length === 100) {
      limitations.push(
        "GitHub pagination is capped at the first 100 comments and timeline events in V1.",
      );
    }
    if (timelineResult.unavailable) {
      limitations.push(
        "GitHub timeline retrieval failed; issue and comment evidence is available, but timeline evidence is unavailable.",
      );
    }
    return {
      untrustedContent: true,
      issue: {
        repository: repositoryMetadata.full_name,
        number: issue.number,
        url: issue.html_url,
        title: issue.title,
        body: issue.body ?? "",
        state: issue.state,
        labels: issue.labels.flatMap((label) => (label.name ? [label.name] : [])),
        author: issue.user.login ?? "unknown",
        createdAt: issue.created_at,
        updatedAt: issue.updated_at,
      },
      comments: comments.map((comment) => ({
        id: comment.id,
        author: comment.user.login ?? "unknown",
        body: comment.body ?? "",
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
        untrustedContent: true,
      })),
      timeline: timelineResult.timeline,
      limitations,
    };
  }

  async searchIssues(input: {
    queryTerms: string[];
    state?: "open" | "closed" | "all";
    labels?: string[];
    limit?: number;
  }): Promise<object> {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    assertCondition(
      input.queryTerms.length > 0 && input.queryTerms.length <= 10,
      "INVALID_SEARCH",
      "Provide between one and ten query terms",
    );
    const cleanTerms = input.queryTerms.map((term) => {
      assertCondition(
        term.length > 0 &&
          term.length <= 120 &&
          !/[\r\n]/u.test(term) &&
          !/\b(?:repo|org|user|is|in|label|state):/iu.test(term),
        "INVALID_SEARCH_TERM",
        "Search terms cannot contain GitHub search qualifiers",
      );
      return `"${term.replaceAll('"', '\\"')}"`;
    });
    const cleanLabels = (input.labels ?? []).map((label) => {
      assertCondition(
        /^[\w .:+/-]{1,80}$/u.test(label),
        "INVALID_LABEL",
        "Label contains unsupported characters",
      );
      return `label:"${label.replaceAll('"', '\\"')}"`;
    });
    const qualifiers = [
      "repo:microsoft/TypeScript",
      "is:issue",
      ...(input.state && input.state !== "all" ? [`state:${input.state}`] : []),
      ...cleanLabels,
    ];
    const query = [...cleanTerms, ...qualifiers].join(" ");
    const response = await this.#api<GitHubSearchResponse>(
      `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=${limit}&sort=reactions&order=desc`,
    );
    return {
      untrustedContent: true,
      totalCount: response.total_count,
      incomplete: response.incomplete_results,
      results: response.items.map((issue) => ({
        number: issue.number,
        url: issue.html_url,
        title: issue.title,
        bodyExcerpt: (issue.body ?? "").slice(0, 2_000),
        state: issue.state,
        labels: issue.labels.flatMap((label) => (label.name ? [label.name] : [])),
        updatedAt: issue.updated_at,
      })),
    };
  }

  async findDuplicateCandidates(
    issueNumber: number,
    limit = 20,
  ): Promise<object> {
    assertCondition(
      Number.isInteger(issueNumber) && issueNumber > 0,
      "INVALID_ISSUE_NUMBER",
      "Issue number must be positive",
    );
    const issue = (await this.readIssue(
      `https://github.com/microsoft/TypeScript/issues/${issueNumber}`,
    )) as {
      issue: { title: string; body: string; labels: string[] };
    };
    const codes = [
      ...issue.issue.title.matchAll(/\bTS\d{3,5}\b/giu),
      ...issue.issue.body.matchAll(/\bTS\d{3,5}\b/giu),
    ].map((match) => match[0]);
    const options = [
      ...issue.issue.body.matchAll(/--[A-Za-z][\w-]*/gu),
    ].map((match) => match[0]);
    const titleWords = issue.issue.title
      .replace(/[^\p{L}\p{N}_ ]/gu, " ")
      .split(/\s+/u)
      .filter((word) => word.length >= 5)
      .slice(0, 5);
    const terms = [...new Set([...codes, ...options, ...titleWords])].slice(0, 8);
    assertCondition(
      terms.length > 0,
      "INSUFFICIENT_DUPLICATE_EVIDENCE",
      "The issue does not contain enough searchable evidence",
    );
    const search = (await this.searchIssues({
      queryTerms: terms,
      state: "all",
      limit: Math.min(limit + 1, 50),
    })) as {
      results: Array<{ number: number; title: string; bodyExcerpt: string; [key: string]: unknown }>;
    };
    return {
      issueNumber,
      extractedEvidence: { diagnosticCodes: codes, compilerOptions: options, terms },
      candidates: search.results
        .filter((candidate) => candidate.number !== issueNumber)
        .slice(0, limit)
        .map((candidate) => {
          const haystack = `${candidate.title} ${candidate.bodyExcerpt}`.toLowerCase();
          const evidence = terms.filter((term) => haystack.includes(term.toLowerCase()));
          return { ...candidate, matchingEvidence: evidence };
        }),
      limitations: [
        "Duplicate candidates are ranked GitHub text-search results, not a duplicate verdict.",
      ],
    };
  }

  async readSource(input: {
    repository: "microsoft/TypeScript" | "microsoft/typescript-go";
    ref: string;
    path: string;
  }): Promise<object> {
    assertCondition(
      /^[A-Za-z0-9._/-]{1,200}$/u.test(input.ref) &&
        !input.ref.includes("..") &&
        !input.ref.startsWith("-"),
      "INVALID_GIT_REF",
      "Git ref contains unsupported characters",
    );
    assertCondition(
      input.path.length > 0 &&
        input.path.length <= 1_000 &&
        !input.path.split(/[\\/]/u).includes("..") &&
        !input.path.includes(":"),
      "INVALID_SOURCE_PATH",
      "Source path is unsafe",
    );
    const encodedPath = input.path
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    const result = await safeFetch(
      `https://raw.githubusercontent.com/${input.repository}/${encodeURIComponent(input.ref)}/${encodedPath}`,
      {
        expectedType: "text",
        maxBytes: 2 * 1024 * 1024,
        absoluteMaxBytes: this.#config.maximumFetchBytes,
        timeoutMs: this.#config.fetchTimeoutMs,
      },
    );
    return {
      repository: input.repository,
      ref: input.ref,
      path: input.path,
      content: Buffer.from(result.bytes).toString("utf8"),
      sha256: result.sha256,
      bytes: result.bytes.byteLength,
      untrustedContent: true,
    };
  }
}
