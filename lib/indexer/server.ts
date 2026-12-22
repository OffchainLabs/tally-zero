import "server-only";

const DEFAULT_TIMEOUT_MS = 10_000;
const PROXY_SECRET_HEADER = "x-governance-indexer-secret";

/** Thrown by indexerFetch when GOVERNANCE_INDEXER_URL is unset. */
export class IndexerUnconfiguredError extends Error {
  constructor() {
    super("Governance indexer is not configured.");
    this.name = "IndexerUnconfiguredError";
  }
}

export class IndexerProxyAuthenticationError extends Error {
  constructor() {
    super("Indexer proxy authentication failed.");
    this.name = "IndexerProxyAuthenticationError";
  }
}

export function getIndexerUrl(): string | null {
  // eslint-disable-next-line no-process-env
  const value = process.env.GOVERNANCE_INDEXER_URL?.trim();
  return value ? value.replace(/\/+$/, "") : null;
}

type IndexerFetchInit = RequestInit & {
  /** Inbound request cookie to forward (carries the SIWE session). */
  cookie?: string | null;
  /** Abort after this many ms (default 10s). */
  timeoutMs?: number;
};

/**
 * Fetch a path on the indexer with the shared boilerplate: base-URL resolution
 * (throws IndexerUnconfiguredError if unset), `accept: json`, optional cookie
 * forwarding, and an abort timeout. Returns the raw upstream `Response`; callers
 * decide how to map status codes (or use `indexerErrorResponse` for the common
 * "just relay the indexer" 503/502 mapping).
 */
export async function indexerFetch(
  path: string,
  init: IndexerFetchInit = {}
): Promise<Response> {
  const base = getIndexerUrl();
  if (!base) throw new IndexerUnconfiguredError();

  const { cookie, timeoutMs = DEFAULT_TIMEOUT_MS, headers, ...rest } = init;
  const url = `${base}${path}`;
  const upstreamHeaders = new Headers(headers);
  if (!upstreamHeaders.has("accept")) {
    upstreamHeaders.set("accept", "application/json");
  }
  if (cookie && !upstreamHeaders.has("cookie")) {
    upstreamHeaders.set("cookie", cookie);
  }
  upstreamHeaders.delete(PROXY_SECRET_HEADER);

  // eslint-disable-next-line no-process-env
  const secret = process.env.GOVERNANCE_INDEXER_SHARED_SECRET?.trim();
  if (secret !== undefined) {
    const target = new URL(url);
    if (
      !/^[a-z0-9_-]+$/i.test(secret) ||
      target.protocol !== "https:" ||
      target.origin !== new URL(base).origin
    ) {
      throw new IndexerUnconfiguredError();
    }
    upstreamHeaders.set(PROXY_SECRET_HEADER, secret);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...rest,
      // Fetch can forward custom headers to a different origin on redirect.
      redirect: secret === undefined ? rest.redirect : "error",
      signal: controller.signal,
      headers: upstreamHeaders,
    });
    if (
      response.status === 401 &&
      response.headers.get("www-authenticate") === "IndexerProxy"
    ) {
      void response.body?.cancel().catch(() => {});
      throw new IndexerProxyAuthenticationError();
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Standard error → Response for routes that just relay the indexer:
 * unconfigured → 503, anything else (network/timeout) → 502.
 */
export function indexerErrorResponse(error: unknown): Response {
  if (error instanceof IndexerUnconfiguredError) {
    return Response.json({ error: error.message }, { status: 503 });
  }
  return Response.json(
    { error: "Indexer upstream error." },
    { status: 502, headers: { "cache-control": "no-store" } }
  );
}
