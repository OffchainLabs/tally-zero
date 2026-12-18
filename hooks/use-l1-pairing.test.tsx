// @vitest-environment jsdom
import {
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { type Address, getAddress, type PublicClient, zeroAddress } from "viem";
import { afterEach, expect, it, vi } from "vitest";

import type { PinnedDeployment } from "@/lib/l1-voting/trust";

import {
  L1VotingApiContext,
  useL1Pairing,
  useSuggestedDelegates,
} from "./use-l1-pairing";

afterEach(cleanup);

const voter = getAddress(`0x${"e1".padStart(40, "0")}`);
const delegate = getAddress(`0x${"d1".padStart(40, "0")}`);

/** Shows a render error as text, so a throw fails the assertion instead of the run. */
class Caught extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    return this.state.error ? (
      <p>failed: {this.state.error.message}</p>
    ) : (
      this.props.children
    );
  }
}

function Suggestions() {
  const { delegates } = useSuggestedDelegates(voter, undefined, undefined);
  // Counts only once the indexer's body has been read, so "0 suggested" is not the first render's
  const read = useQueryClient().getQueryState(["l1-voting", "registrations"]);
  return (
    <p>
      {read?.status === "success" ? `${delegates.length} suggested` : "reading"}
    </p>
  );
}

it.each([
  ["an object", { registrations: [] }, 0],
  [
    "an array with entries that are not objects",
    [null, "x", { l1Address: voter, l2Delegate: delegate }],
    1,
  ],
  [
    "an array with an entry whose addresses are wrapped in lists",
    [
      { l1Address: [voter], l2Delegate: [delegate] },
      { l1Address: voter, l2Delegate: delegate },
    ],
    1,
  ],
])(
  "keeps working on a registrations body that is %s",
  async (_label, body, count) => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <L1VotingApiContext.Provider
          value={{
            registration: vi.fn(),
            registrations: async () => body as never,
          }}
        >
          <Caught>
            <Suggestions />
          </Caught>
        </L1VotingApiContext.Provider>
      </QueryClientProvider>
    );
    expect(await screen.findByText(`${count} suggested`)).toBeTruthy();
  }
);

/** A chain read by address: what each address names in DelegateMapping, and its code. */
function fakeClient(
  uid: string,
  names: Record<string, Address>,
  code: Record<string, string>
) {
  return {
    uid,
    readContract: async ({ args }: { args: [Address] }) =>
      names[args[0]] ?? zeroAddress,
    getCode: async ({ address }: { address: Address }) => code[address] ?? "0x",
  } as unknown as PublicClient;
}

const pin = {
  l1DelegateMapping: getAddress(`0x${"04".padStart(40, "0")}`),
  l2DelegateMapping: getAddress(`0x${"08".padStart(40, "0")}`),
  l1ChainId: 1,
  l2ChainId: 42161,
} as PinnedDeployment;

function Pairing({ l1, l2 }: { l1: PublicClient; l2: PublicClient }) {
  const { data } = useL1Pairing({
    l1,
    l2,
    deployment: pin,
    arbitrum: delegate,
    ethereum: voter,
  });
  return (
    <p>{data ? `${data.status} signs:${data.arbitrumSigns}` : "reading"}</p>
  );
}

it.each([
  ["a contract on Ethereum can't sign for it", "0x6080", "broken signs:false"],
  [
    "an EIP-7702 account on Ethereum still signs for it",
    `0xef0100${"ab".repeat(20)}`,
    "signing signs:true",
  ],
])(
  "an address with no code on Arbitrum One that another address names on Ethereum: %s",
  async (_label, ethereumCode, shown) => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Pairing
          l1={fakeClient(
            "l1",
            { [voter]: delegate },
            { [delegate]: ethereumCode }
          )}
          l2={fakeClient("l2", {}, {})}
        />
      </QueryClientProvider>
    );
    expect(await screen.findByText(shown)).toBeTruthy();
  }
);
