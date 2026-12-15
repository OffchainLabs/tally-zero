// The Safe Transaction Service's list of the Safes a wallet signs for, behind "Find my Safes".
// Read only: the app sends the service nothing to propose, sign or confirm. Plain fetch against
// the service's v1 REST API; no SDK.

import { type Address, getAddress, isAddress } from "viem";

/** Safe's hosted services, by chain id. The local chains have none. */
export const DEFAULT_SAFE_TX_SERVICE_URLS: Readonly<Record<number, string>> = {
  42161: "https://api.safe.global/tx-service/arb1",
};

/** The service for `chainId`, or null when there is none. Always Safe's own host. */
export function safeTxServiceUrl(chainId: number): string | null {
  return DEFAULT_SAFE_TX_SERVICE_URLS[chainId] ?? null;
}

export class SafeTxServiceError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "SafeTxServiceError";
  }
}

export function safeTxServiceClient(baseUrl: string, fetcher = fetch) {
  const api = `${baseUrl}/api/v1`;
  return {
    /**
     * The Safes the service lists `owner` as an owner of; empty for an address it doesn't know.
     * Only candidates: a caller checks each with `getOwners` on chain before trusting it.
     */
    async safesOf(owner: Address): Promise<Address[]> {
      const response = await fetcher(
        `${api}/owners/${getAddress(owner)}/safes/`
      );
      if (response.status === 404) return [];
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new SafeTxServiceError(
          `Safe Transaction Service ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`,
          response.status
        );
      }
      const body = (await response.json()) as { safes?: unknown };
      const safes = Array.isArray(body?.safes) ? body.safes : [];
      return safes
        .filter(
          (safe): safe is string => typeof safe === "string" && isAddress(safe)
        )
        .map((safe) => getAddress(safe));
    },
  };
}
