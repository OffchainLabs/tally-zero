// @vitest-environment jsdom
import {
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { getAddress } from "viem";
import { afterEach, expect, it, vi } from "vitest";

import { L1VotingApiContext, useSuggestedDelegates } from "./use-l1-pairing";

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
