"use client";

/**
 * The registration page (/delegates/l1-registration) in made-up states, to review it at a glance.
 * The picker chooses a state for the real page (`PairingFlow`), over a fake wallet, fake
 * chains and a fake indexer that answer from the state's facts (./fake-chain, ./states). Nothing
 * leaves the browser, and the wallet sends and signs nothing. Served at
 * /dev/l1-registration-prototype outside production.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ChevronDown, FlaskConical } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { type Address, getAddress, isAddress } from "viem";
import { WagmiProvider } from "wagmi";

import {
  L1RegistrationSkeleton,
  PairingFlow,
} from "@/components/l1-voting/L1Registration";
import { PairingSession } from "@/components/l1-voting/registration/use-pairing-draft";
import { L1VotingApiContext } from "@/hooks/use-l1-pairing";

import { cn } from "@/lib/utils";
import { AdvancedScenarios, CommonPairings, Options } from "./ScenarioPicker";
import {
  fakeIndexer,
  PROTOTYPE_DEPLOYMENT,
  prototypeConfig,
  type Side,
} from "./fake-chain";
import {
  ADVANCED_STATES,
  factsFor,
  type Holding,
  HOLDINGS,
  type PrototypeState,
  SAFE_STAGES,
  SAME_EOA,
  WALLET,
} from "./states";

/** A copied link selects addresses only. Never infer approvals or wallet types
 * from a link. Only the simulated Safes have known deployments here. */
function openingState(params: URLSearchParams): PrototypeState {
  const side = (name: Side) => {
    const value = params.get(name);
    return value && isAddress(value) ? getAddress(value) : WALLET;
  };
  const arbitrum = side("arbitrum");
  const ethereum = side("ethereum");
  if (arbitrum === WALLET && ethereum === WALLET) return SAME_EOA;
  for (const stages of Object.values(SAFE_STAGES)) {
    const start = stages[0]!;
    if (start.safes?.arbitrum === arbitrum && start.safes.ethereum === ethereum)
      return start;
  }
  return {
    id: "incoming-link",
    name: "Pairing link",
    label: "Check the addresses from the link.",
    wallet: WALLET,
    claims: [],
    link: { arbitrum, ethereum },
  };
}

export function RegistrationPrototype() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [picked, setPicked] = useState(() => ({
    state: openingState(params),
    holding: "held" as Holding,
    run: 0,
  }));
  const [showScenarios, setShowScenarios] = useState(false);
  const other = !picked.state.safes && picked.state !== SAME_EOA;
  // A pick remounts the page. A link state puts its pair in the URL, where the page reads it.
  const pick = (state: PrototypeState, holding: Holding) => {
    setPicked(({ run }) => ({ state, holding, run: run + 1 }));
    const link = state.link && new URLSearchParams(state.link).toString();
    router.replace(link ? `${pathname}?${link}` : pathname, { scroll: false });
  };
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 items-start gap-3 px-1.5 py-3 min-[360px]:px-3 sm:gap-6 sm:px-6 sm:py-6 lg:max-w-[83rem] lg:grid-cols-[minmax(28rem,1fr)_minmax(0,48rem)]">
      <section className="min-w-0 space-y-2 rounded-xl border bg-card/30 p-3 sm:space-y-4 sm:p-4">
        <div>
          <h1 className="flex items-center gap-2 font-semibold">
            <FlaskConical className="h-4 w-4 text-amber-400" aria-hidden />
            Registration prototype
          </h1>
          <p className="mt-1 text-xs text-muted-foreground">
            Simulated chain data. Nothing is signed or sent.
          </p>
        </div>
        <CommonPairings
          current={picked.state}
          onPick={(state) => {
            setShowScenarios(false);
            pick(state, picked.holding);
          }}
        />
        <Options
          label="Voting power · 100M ARB"
          items={HOLDINGS.map(({ id, label }) => ({
            label,
            selected: picked.holding === id,
            onPick: () => setPicked((current) => ({ ...current, holding: id })),
            testId: `proto-holding-${id}`,
          }))}
        />
        <div className="border-t pt-2 sm:pt-3">
          <button
            type="button"
            aria-expanded={showScenarios}
            aria-controls="advanced-pairings"
            data-testid="proto-advanced"
            className="flex w-full items-center justify-between gap-2 rounded py-1 text-left focus-visible:outline-ring"
            onClick={() => setShowScenarios(!showScenarios)}
          >
            <span>
              <span className="block text-sm font-medium">More scenarios</span>
              <span className="block text-xs text-muted-foreground">
                {other
                  ? picked.state.name
                  : "Mixed wallets, pairing links and network errors"}
              </span>
            </span>
            <ChevronDown
              aria-hidden
              className={cn(
                "h-4 w-4 shrink-0 transition-transform",
                showScenarios ? "rotate-180" : ""
              )}
            />
          </button>
          <div id="advanced-pairings" hidden={!showScenarios}>
            {showScenarios && (
              <div className="pt-3">
                <AdvancedScenarios
                  current={ADVANCED_STATES.find((s) => s === picked.state)}
                  onPick={(state) => pick(state, picked.holding)}
                />
              </div>
            )}
          </div>
        </div>
      </section>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <StatePage
          key={picked.run}
          state={picked.state}
          holding={picked.holding}
          initialLoad={picked.run === 0}
        />
      </div>
    </div>
  );
}

function StatePage({
  state,
  holding,
  initialLoad,
}: {
  state: PrototypeState;
  holding: Holding;
  initialLoad: boolean;
}) {
  const params = useSearchParams();
  const [fake] = useState(() => {
    // One draft per scenario, shared only by its simulated wallets.
    let draft = state.safes ? JSON.stringify(state.safes) : null;
    const storage = {
      getItem: () => draft,
      setItem: (_: string, value: string) => {
        draft = value;
      },
      removeItem: () => {
        draft = null;
      },
    };
    let currentHolding = holding;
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
      storage,
      facts,
      indexer: fakeIndexer(facts),
      setHolding(next: Holding) {
        if (currentHolding === next) return;
        currentHolding = next;
        const { balances, delegates } = factsFor(state, next);
        Object.assign(facts, { balances, delegates });
        void queryClient.invalidateQueries({
          queryKey: ["l1-voting", "own-delegation"],
        });
      },
    };
  });
  // A balance preview should never remount the form, change its wallet or
  // replay a link over an address or method the user has since edited.
  useEffect(() => {
    fake.setHolding(holding);
  }, [fake, holding]);
  const [wallet, setWallet] = useState(() => ({
    key: 0,
    config: prototypeConfig(fake.facts, state.wallet, state.on ?? "arbitrum"),
  }));
  function connect(address: Address, side: Side) {
    const config = prototypeConfig(fake.facts, address, side);
    setWallet({ key: wallet.key + 1, config });
  }
  // Allow an incoming link on first load. After a pick, wait for the new URL so the
  // previous scenario's link can't take precedence over the newly selected pair.
  const [ready, setReady] = useState(initialLoad);
  if (
    !ready &&
    params.get("arbitrum") === (state.link?.arbitrum ?? null) &&
    params.get("ethereum") === (state.link?.ethereum ?? null)
  )
    setReady(true);

  if (!ready) return <L1RegistrationSkeleton />;
  return (
    <WagmiProvider
      key={wallet.key}
      config={wallet.config}
      reconnectOnMount={false}
    >
      <QueryClientProvider client={fake.queryClient}>
        <L1VotingApiContext.Provider value={fake.indexer}>
          <PairingSession.Provider value={{ storage: fake.storage, connect }}>
            <PairingFlow deployment={PROTOTYPE_DEPLOYMENT} />
          </PairingSession.Provider>
        </L1VotingApiContext.Provider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
