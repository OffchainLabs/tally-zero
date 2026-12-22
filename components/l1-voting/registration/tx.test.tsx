// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { type Address, zeroAddress } from "viem";
import { expect, it, vi } from "vitest";

import { useTxActions } from "./tx";

it("retires a queued removal only after a read confirms the claim is gone", async () => {
  const account = "0x1111111111111111111111111111111111111111";
  const voter = "0x2222222222222222222222222222222222222222";
  const { result, rerender } = renderHook(
    (arbitrum: Address | null | undefined) =>
      useTxActions(vi.fn(), `${account}-${zeroAddress}`, account, {
        arbitrum: {
          chainId: 42161,
          mapping: account,
          read: arbitrum,
          client: { waitForTransactionReceipt: vi.fn() },
        },
        ethereum: { chainId: 1, mapping: account, read: null },
      }),
    { initialProps: voter as Address | null | undefined }
  );
  await act(() =>
    result.current.run("arbitrum", "remove", zeroAddress, async () => ({
      hash: `0x${"ab".repeat(32)}`,
      queued: true,
    }))
  );
  rerender(undefined);
  expect(result.current.states.arbitrum?.phase).toBe("queued");
  rerender(null);
  expect(result.current.states.arbitrum).toBeUndefined();
  rerender(voter);
  expect(result.current.states.arbitrum).toBeUndefined();
});
