import { BaseError } from "viem";

/** viem's full message can include the RPC URL, credentials and request body. */
export function readErrorText(error: Error | null | undefined): string {
  if (!error) return "";
  return error instanceof BaseError ? error.shortMessage : error.message;
}
