"use client";

/**
 * The registration page (/delegates/l1-registration) in made-up states, to review it at a glance.
 * The picker chooses a state; under it is the real page (`PairingFlow`), over a fake wallet, fake
 * chains and a fake indexer that answer from the state's facts (./fake-chain, ./states). Nothing
 * leaves the browser, and the wallet sends and signs nothing. Served at
 * /dev/l1-registration-prototype outside production.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { WagmiProvider } from "wagmi";

import {
  L1RegistrationSkeleton,
  PairingFlow,
} from "@/components/l1-voting/L1Registration";
import { Button } from "@/components/ui/Button";
import { STORAGE_KEYS } from "@/config/storage-keys";
import { L1VotingApiContext } from "@/hooks/use-l1-pairing";

import {
  fakeIndexer,
  PROTOTYPE_DEPLOYMENT,
  prototypeConfig,
} from "./fake-chain";
import {
  factsFor,
  type Holding,
  HOLDINGS,
  type PrototypeState,
  STATES,
} from "./states";

/** The page keeps an unfinished pair in the session. A made-up one must not reach the real page. */
function clearDraft() {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.L1_PAIRING_DRAFT);
  } catch {
    // Nothing was kept.
  }
}

export function RegistrationPrototype() {
  const router = useRouter();
  const pathname = usePathname();
  const [picked, setPicked] = useState({
    state: STATES[0]!,
    holding: "held" as Holding,
    run: 0,
  });
  // A pick remounts the page. A link state puts its pair in the URL, where the page reads it.
  const pick = (state: PrototypeState, holding: Holding) => {
    setPicked(({ run }) => ({ state, holding, run: run + 1 }));
    const link = state.link && new URLSearchParams(state.link).toString();
    router.replace(link ? `${pathname}?${link}` : pathname, { scroll: false });
  };
  const choices = <T,>(
    items: { id: T; label: string }[],
    current: T,
    onPick: (id: T) => void,
    testId: string
  ) => (
    <div className="flex flex-wrap gap-2">
      {items.map((item) => (
        <Button
          key={String(item.id)}
          size="sm"
          data-testid={`${testId}-${String(item.id)}`}
          variant={item.id === current ? "default" : "outline"}
          // The labels name the chain of each claim, so they run long: they wrap.
          className="h-auto min-h-9 whitespace-normal py-1.5 text-left"
          onClick={() => onPick(item.id)}
        >
          {item.label}
        </Button>
      ))}
    </div>
  );
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 py-6">
      <div className="space-y-2 rounded-md border border-dashed border-amber-500/50 p-3 text-xs">
        <p className="font-medium text-amber-600 dark:text-amber-400">
          Prototype: the registration page over made-up chain data. It sends
          nothing. Pick a state:
        </p>
        {choices(
          STATES,
          picked.state.id,
          (id) => pick(STATES.find((s) => s.id === id)!, picked.holding),
          "proto-state"
        )}
        <p className="pt-1 font-medium text-amber-600 dark:text-amber-400">
          The connected wallet&apos;s voting power (100M ARB):
        </p>
        {choices(
          HOLDINGS,
          picked.holding,
          (id) => pick(picked.state, id),
          "proto-holding"
        )}
      </div>
      <StatePage
        key={picked.run}
        state={picked.state}
        holding={picked.holding}
      />
    </div>
  );
}

function StatePage({
  state,
  holding,
}: {
  state: PrototypeState;
  holding: Holding;
}) {
  const params = useSearchParams();
  const [fake] = useState(() => {
    // Before the page first renders: it opens on a pair kept in the session.
    clearDraft();
    const facts = factsFor(state, holding);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Addresses show no delegate profile names here, and nothing asks the indexer for one.
    queryClient.setQueryDefaults(["siwe", "public-profile"], {
      enabled: false,
    });
    return {
      queryClient,
      config: prototypeConfig(facts, state.wallet, state.on ?? "arbitrum"),
      indexer: fakeIndexer(facts),
    };
  });
  useEffect(() => clearDraft, []);
  // A link state opens once its pair is in the URL. The page then takes it off the URL.
  const [ready, setReady] = useState(!state.link);
  if (
    !ready &&
    params.get("arbitrum") === state.link?.arbitrum &&
    params.get("ethereum") === state.link?.ethereum
  )
    setReady(true);

  if (!ready) return <L1RegistrationSkeleton />;
  return (
    <WagmiProvider config={fake.config} reconnectOnMount={false}>
      <QueryClientProvider client={fake.queryClient}>
        <L1VotingApiContext.Provider value={fake.indexer}>
          <PairingFlow deployment={PROTOTYPE_DEPLOYMENT} />
        </L1VotingApiContext.Provider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
