import {
  BaseError,
  ExecutionRevertedError,
  HttpRequestError,
  ProviderRpcError,
  RpcError,
  RpcRequestError,
} from "viem";

// viem's advice after an invalid-parameters answer: a reader gave none of the parameters.
const PARAMS_ADVICE =
  /\s*Double check you have provided the correct parameters\./;
const ANY_URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const MAX_REASON = 200;

/** The RPC URLs in an error's chain, and the parts of each that can carry a key. */
function urlParts(error: BaseError): string[] {
  const parts: string[] = [];
  error.walk((e) => {
    const url = (e as { url?: unknown } | null)?.url;
    if (typeof url !== "string") return false;
    parts.push(url);
    try {
      const { host, pathname, searchParams, username, password } = new URL(url);
      parts.push(
        host + pathname,
        ...pathname.split("/"),
        ...searchParams.values(),
        username,
        password
      );
    } catch {}
    return false;
  });
  return parts.filter((part) => part.length >= 8);
}

/**
 * What the RPC itself answered: a JSON-RPC error's message, or the message in an HTTP error's JSON
 * body. Empty for a revert, whose reason viem's short message already gives, for a wallet's own
 * answer (EIP-1193), and for a reason that quotes the RPC URL or a request.
 */
function rpcReason(error: BaseError, http: HttpRequestError | null): string {
  if (error.walk((e) => e instanceof ExecutionRevertedError)) return "";
  const rpc = error.walk(
    (e) =>
      (e instanceof RpcError && !(e instanceof ProviderRpcError)) ||
      e instanceof RpcRequestError
  );
  let reason = rpc instanceof BaseError ? rpc.details : "";
  if (!reason && http?.details) {
    try {
      const body: unknown = JSON.parse(http.details);
      const message = (body as { message?: unknown } | null)?.message;
      if (typeof message === "string") reason = message;
    } catch {}
  }
  if (
    /jsonrpc/i.test(reason) ||
    urlParts(error).some((part) => reason.includes(part))
  )
    return "";
  reason = reason
    .replace(ANY_URL, "")
    .replace(/\s+/g, " ")
    .replace(/[\s:]+$/, "")
    .trim();
  if (reason.length > MAX_REASON) reason = `${reason.slice(0, MAX_REASON)}…`;
  return error.shortMessage.toLowerCase().includes(reason.toLowerCase())
    ? ""
    : reason;
}

/**
 * An error as a reader can see it: viem's short message, the HTTP status, and the RPC's own
 * reason. viem's full message can include the RPC URL, credentials and request body; this never
 * does.
 */
export function readErrorText(error: Error | null | undefined): string {
  if (!error) return "";
  if (!(error instanceof BaseError)) return error.message;
  const found = error.walk((e) => e instanceof HttpRequestError);
  const http = found instanceof HttpRequestError ? found : null;
  const reason = rpcReason(error, http);
  return [
    error.shortMessage.replace(PARAMS_ADVICE, ""),
    http?.status &&
      `Status ${http.status}${http.status === 429 ? " (rate limited)" : ""}.`,
    reason && `The RPC said: ${reason}${/[.!?…]$/.test(reason) ? "" : "."}`,
  ]
    .filter(Boolean)
    .join(" ");
}
