import { lookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import ipaddr from "ipaddr.js";
import { Agent, fetch } from "undici";
import { assertCondition, TriageError } from "../errors.js";

export type ExpectedResourceType = "text" | "playground" | "github-attachment";

const exactHosts = new Set([
  "github.com",
  "api.github.com",
  "raw.githubusercontent.com",
  "typescriptlang.org",
  "www.typescriptlang.org",
  "tsplay.dev",
  "registry.npmjs.org",
  "objects.githubusercontent.com",
  "user-images.githubusercontent.com",
  "github-production-user-asset-6210df.s3.amazonaws.com",
]);

function isAllowedAttachmentHost(hostname: string): boolean {
  return (
    hostname.endsWith(".githubusercontent.com") ||
    /^github-production-user-asset-[a-z0-9-]+\.s3\.amazonaws\.com$/u.test(
      hostname,
    )
  );
}

export function validateAllowedUrl(
  input: string,
  expectedType: ExpectedResourceType,
): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TriageError("INVALID_URL", "The URL is not valid");
  }
  assertCondition(url.protocol === "https:", "URL_NOT_ALLOWED", "HTTPS is required");
  assertCondition(
    url.username === "" && url.password === "",
    "URL_NOT_ALLOWED",
    "Embedded URL credentials are not allowed",
  );
  assertCondition(url.port === "", "URL_NOT_ALLOWED", "Custom ports are not allowed");

  const host = url.hostname.toLowerCase();
  const allowed =
    exactHosts.has(host) ||
    (expectedType === "github-attachment" && isAllowedAttachmentHost(host));
  assertCondition(allowed, "URL_NOT_ALLOWED", `Host ${host} is not allowlisted`);

  if (expectedType === "playground") {
    assertCondition(
      host === "typescriptlang.org" ||
        host === "www.typescriptlang.org" ||
        host === "tsplay.dev",
      "URL_NOT_ALLOWED",
      "Playground fetches require a TypeScript playground host",
    );
  }
  return url;
}

export function isPublicAddress(address: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(address);
  } catch {
    return false;
  }
  if (parsed.kind() === "ipv6") {
    const ipv6 = parsed as ipaddr.IPv6;
    if (ipv6.isIPv4MappedAddress()) {
      parsed = ipv6.toIPv4Address();
    }
  }
  return parsed.range() === "unicast";
}

export async function assertPublicDns(hostname: string): Promise<string[]> {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  assertCondition(
    addresses.length > 0,
    "DNS_FAILURE",
    "The host did not resolve",
  );
  for (const { address } of addresses) {
    assertCondition(
      isPublicAddress(address),
      "PRIVATE_ADDRESS_REJECTED",
      `Host resolved to a non-public address: ${address}`,
    );
  }
  return addresses.map(({ address }) => address);
}

export interface SafeFetchOptions {
  expectedType: ExpectedResourceType;
  maxBytes: number;
  absoluteMaxBytes: number;
  timeoutMs: number;
  sha256?: string;
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
}

export interface SafeFetchResult {
  finalUrl: string;
  status: number;
  contentType: string;
  bytes: Uint8Array;
  sha256: string;
  redirects: string[];
}

function validateContentType(
  expectedType: ExpectedResourceType,
  contentType: string,
): void {
  if (expectedType === "text" || expectedType === "playground") {
    assertCondition(
      /^(?:text\/|application\/(?:json|javascript|typescript|xml|xhtml\+xml))/iu.test(
        contentType,
      ),
      "MIME_TYPE_REJECTED",
      `Unexpected content type: ${contentType || "(missing)"}`,
    );
  }
}

export async function safeFetch(
  input: string,
  options: SafeFetchOptions,
): Promise<SafeFetchResult> {
  assertCondition(
    options.maxBytes > 0 && options.maxBytes <= options.absoluteMaxBytes,
    "INVALID_SIZE_LIMIT",
    "Requested maximum size is outside server policy",
  );

  let current = validateAllowedUrl(input, options.expectedType);
  const redirects: string[] = [];
  const dispatcher = new Agent({
    connect: {
      lookup: (hostname: string, lookupOptions: any, callback: any) => {
        void lookup(hostname, { all: true, verbatim: true })
          .then((addresses) => {
            const rejected = addresses.find(
              ({ address }) => !isPublicAddress(address),
            );
            if (rejected) {
              const error = new Error(
                `Host resolved to a non-public address: ${rejected.address}`,
              ) as NodeJS.ErrnoException;
              error.code = "PRIVATE_ADDRESS_REJECTED";
              callback(error);
              return;
            }
            const selected =
              addresses.find(
                ({ family }) =>
                  !lookupOptions.family || family === lookupOptions.family,
              ) ?? addresses[0];
            if (!selected) {
              const error = new Error(
                "The host did not resolve",
              ) as NodeJS.ErrnoException;
              error.code = "ENOTFOUND";
              callback(error);
              return;
            }
            if (lookupOptions.all) {
              callback(null, addresses);
            } else {
              callback(null, selected.address, selected.family);
            }
          })
          .catch((error: NodeJS.ErrnoException) => callback(error));
      },
    },
    headersTimeout: options.timeoutMs,
    bodyTimeout: options.timeoutMs,
    maxResponseSize: options.maxBytes,
  });
  try {
    for (let redirectCount = 0; redirectCount <= 5; redirectCount++) {
      await assertPublicDns(current.hostname);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
      timeout.unref();
      let response;
      try {
        response = await fetch(current, {
        method: options.method ?? "GET",
        redirect: "manual",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: {
          accept:
            options.expectedType === "github-attachment"
              ? "*/*"
              : "text/plain, application/json;q=0.9, text/html;q=0.8",
          "accept-encoding": "identity",
          "user-agent": "typescript-triage-mcp/0.1",
          ...options.headers,
        },
        signal: controller.signal,
          dispatcher,
        });
      } finally {
        clearTimeout(timeout);
      }

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        assertCondition(location, "INVALID_REDIRECT", "Redirect lacked a Location header");
        current = validateAllowedUrl(
          new URL(location, current).toString(),
          options.expectedType,
        );
        redirects.push(current.toString());
        continue;
      }

      assertCondition(
        response.ok,
        "FETCH_FAILED",
        `Remote server returned HTTP ${response.status}`,
        { status: response.status },
      );
      const declaredLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(declaredLength)) {
        assertCondition(
          declaredLength <= options.maxBytes,
          "RESOURCE_TOO_LARGE",
          "Content-Length exceeds the requested maximum",
        );
      }
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
      validateContentType(options.expectedType, contentType);
      if ((options.method ?? "GET") === "HEAD") {
        return {
          finalUrl: current.toString(),
          status: response.status,
          contentType,
          bytes: new Uint8Array(),
          sha256: createHash("sha256").digest("hex"),
          redirects,
        };
      }

      const reader = response.body?.getReader();
      assertCondition(reader, "FETCH_FAILED", "Response did not contain a body");
      const chunks: Uint8Array[] = [];
      let compressedBytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        compressedBytes += value.byteLength;
        assertCondition(
          compressedBytes <= options.maxBytes,
          "RESOURCE_TOO_LARGE",
          "Downloaded content exceeded the requested maximum",
        );
        chunks.push(value);
      }
      const encoding = response.headers.get("content-encoding") ?? "";
      assertCondition(
        encoding === "" || encoding.toLowerCase() === "identity",
        "ENCODING_REJECTED",
        "Compressed responses are rejected because the V1 client requests identity encoding",
      );
      const expanded = Buffer.concat(chunks);
      assertCondition(
        expanded.byteLength <= options.maxBytes,
        "RESOURCE_TOO_LARGE",
        "Expanded content exceeded the requested maximum",
      );
      const digest = createHash("sha256").update(expanded).digest("hex");
      if (options.sha256) {
        assertCondition(
          digest.toLowerCase() === options.sha256.toLowerCase(),
          "INTEGRITY_MISMATCH",
          "SHA-256 did not match",
        );
      }
      return {
        finalUrl: current.toString(),
        status: response.status,
        contentType,
        bytes: expanded,
        sha256: digest,
        redirects,
      };
    }
    throw new TriageError("TOO_MANY_REDIRECTS", "Fetch exceeded five redirects");
  } finally {
    await dispatcher.close();
  }
}
