// The Safe Transaction Service path for a Safe delegate's claim: one owner proposes the Safe
// transaction with an off-chain EIP-712 signature, others add confirmations, and whoever executes
// gathers them from the service. Plain fetch against the service's v1 REST API; no SDK.

import {
  type Address,
  getAddress,
  type Hex,
  isAddress,
  isAddressEqual,
  isHex,
  recoverAddress,
  recoverMessageAddress,
  size,
} from "viem";

import { isLocalChainsEnabled } from "@/config/chains";
import { env } from "@/env";

import {
  execArgs,
  type OwnerSignature,
  safeEcdsaSignature,
  type SafeTxState,
} from "./safe";

/** Safe's hosted services, by chain id */
export const DEFAULT_SAFE_TX_SERVICE_URLS: Readonly<Record<number, string>> = {
  42161: "https://safe-transaction-arbitrum.safe.global",
};

/**
 * The service for `chainId`, or null when there is none. Only the local chains, which have no
 * hosted service, take one from `NEXT_PUBLIC_SAFE_TX_SERVICE_URL`. Every other chain uses Safe's
 * hosted service, whatever the env says, so a deploy setting can't point Safe owners at another
 * host.
 */
export function safeTxServiceUrl(
  chainId: number,
  configured: string | undefined = env.NEXT_PUBLIC_SAFE_TX_SERVICE_URL,
  local: boolean = isLocalChainsEnabled()
): string | null {
  const url = local
    ? configured || null
    : (DEFAULT_SAFE_TX_SERVICE_URLS[chainId] ?? null);
  return url ? url.replace(/\/+$/, "") : null;
}

/** A confirmation as the service lists it */
export interface SafeServiceConfirmation {
  owner: Address;
  signature: Hex;
  /** "EOA" (EIP-712), "ETH_SIGN", "APPROVED_HASH" or "CONTRACT_SIGNATURE" */
  signatureType: string;
  submissionDate?: string;
  transactionHash?: string | null;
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

type Fetch = typeof fetch;

async function request<T>(
  fetcher: Fetch,
  url: string,
  init?: { method: "POST"; body: unknown }
): Promise<T | null> {
  const response = await fetcher(url, {
    method: init?.method ?? "GET",
    headers: init ? { "Content-Type": "application/json" } : undefined,
    body: init ? JSON.stringify(init.body) : undefined,
  });
  if (response.status === 404 && !init) return null;
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new SafeTxServiceError(
      `Safe Transaction Service ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`,
      response.status
    );
  }
  // POSTs answer 201 with an empty body
  const text = await response.text();
  return text ? (JSON.parse(text) as T) : null;
}

/** The `multisig-transactions` body for the claim transaction, signed by `sender` */
export function proposalBody(
  state: SafeTxState,
  sender: Address,
  signature: Hex,
  origin = "Tally Zero L1 voting registration"
) {
  const [
    to,
    value,
    data,
    operation,
    safeTxGas,
    baseGas,
    gasPrice,
    gasToken,
    refundReceiver,
  ] = execArgs(state.call);
  return {
    to: getAddress(to),
    value: value.toString(),
    data,
    operation,
    safeTxGas: safeTxGas.toString(),
    baseGas: baseGas.toString(),
    gasPrice: gasPrice.toString(),
    gasToken: getAddress(gasToken),
    refundReceiver: getAddress(refundReceiver),
    nonce: state.nonce.toString(),
    contractTransactionHash: state.safeTxHash,
    sender: getAddress(sender),
    signature,
    origin,
  };
}

export function safeTxServiceClient(baseUrl: string, fetcher: Fetch = fetch) {
  const api = `${baseUrl}/api/v1`;
  return {
    /** Proposes the transaction with the sender's signature as its first confirmation */
    async propose(
      state: SafeTxState,
      sender: Address,
      signature: Hex
    ): Promise<void> {
      await request(
        fetcher,
        `${api}/safes/${getAddress(state.safe)}/multisig-transactions/`,
        {
          method: "POST",
          body: proposalBody(state, sender, signature),
        }
      );
    },

    /**
     * The confirmations so far; null when the service has never seen the transaction. Read from
     * the transaction itself: the service answers its confirmations list with an empty 200 even
     * for a hash it does not know, but the transaction with a 404.
     */
    async confirmations(
      safeTxHash: Hex
    ): Promise<SafeServiceConfirmation[] | null> {
      const tx = await request<{ confirmations?: SafeServiceConfirmation[] }>(
        fetcher,
        `${api}/multisig-transactions/${safeTxHash}/`
      );
      return tx ? (tx.confirmations ?? []) : null;
    },

    /**
     * The Safes the service lists `owner` as an owner of; empty for an address it doesn't know.
     * Only candidates: a caller checks each with `getOwners` on chain before trusting it.
     */
    async safesOf(owner: Address): Promise<Address[]> {
      const body = await request<{ safes?: unknown }>(
        fetcher,
        `${api}/owners/${getAddress(owner)}/safes/`
      );
      const safes = Array.isArray(body?.safes) ? body.safes : [];
      return safes
        .filter(
          (safe): safe is string => typeof safe === "string" && isAddress(safe)
        )
        .map((safe) => getAddress(safe));
    },

    /** Adds an owner's signature to a proposed transaction */
    async confirm(safeTxHash: Hex, signature: Hex): Promise<void> {
      await request(
        fetcher,
        `${api}/multisig-transactions/${safeTxHash}/confirmations/`,
        {
          method: "POST",
          body: { signature },
        }
      );
    },
  };
}

export type SafeTxServiceClient = ReturnType<typeof safeTxServiceClient>;

/**
 * The confirmations execution can use as ECDSA signatures, each checked against the owner the
 * service lists for it: an EIP-712 one must recover to that owner over `safeTxHash`, an eth_sign
 * one over the prefixed hash. The service is not trusted to say who approved, so anything else (a
 * malformed entry, a signature over another hash or by someone else) is dropped. An APPROVED_HASH
 * confirmation is only good once it is on chain, where `readSafeTx` already counts it; a contract
 * signature is not supported.
 */
export async function verifiedConfirmations(
  confirmations: SafeServiceConfirmation[],
  safeTxHash: Hex
): Promise<OwnerSignature[]> {
  const verified: OwnerSignature[] = [];
  for (const c of confirmations) {
    const kind =
      c.signatureType === "EOA"
        ? "EIP712"
        : c.signatureType === "ETH_SIGN"
          ? "ETH_SIGN"
          : null;
    if (
      !kind ||
      typeof c.owner !== "string" ||
      !isAddress(c.owner) ||
      !isHex(c.signature) ||
      size(c.signature) !== 65
    )
      continue;
    try {
      // v as plain ECDSA (27/28), whichever form the service stored.
      const signature = safeEcdsaSignature(c.signature, "EIP712");
      const signer =
        kind === "EIP712"
          ? await recoverAddress({ hash: safeTxHash, signature })
          : await recoverMessageAddress({
              message: { raw: safeTxHash },
              signature,
            });
      if (isAddressEqual(signer, c.owner))
        verified.push({
          owner: getAddress(c.owner),
          signature: c.signature,
          kind,
        });
    } catch {
      // Not a recoverable signature: not an approval.
    }
  }
  return verified;
}
