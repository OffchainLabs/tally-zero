"use client";

/**
 * The registration page (/delegates/l1-registration) in made-up states, to review it at a glance.
 * The picker chooses a state for the real page (`PairingFlow`), over a fake wallet, fake
 * chains and a fake indexer that answer from the state's facts (./fake-chain, ./states). Nothing
 * leaves the browser, and the wallet sends and signs nothing. Served at
 * /dev/l1-registration-prototype outside production.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Check, FlaskConical } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { WagmiProvider } from "wagmi";

import { ChainLogo } from "@/components/l1-voting/ChainLogo";
import {
  L1RegistrationSkeleton,
  PairingFlow,
} from "@/components/l1-voting/L1Registration";
import { ChoiceList } from "@/components/l1-voting/registration/VotingChoice";
import { Button } from "@/components/ui/Button";
import { STORAGE_KEYS } from "@/config/storage-keys";
import { L1VotingApiContext } from "@/hooks/use-l1-pairing";

import {
  fakeIndexer,
  PROTOTYPE_DEPLOYMENT,
  prototypeConfig,
  type Side,
} from "./fake-chain";
import {
  factsFor,
  type Holding,
  HOLDINGS,
  OTHER,
  type PrototypeState,
  SAFE,
  SAFE_BOTH,
  STATES,
  VOTER,
  WALLET,
} from "./states";

/** The page keeps an unfinished pair in the session. A made-up one must not reach the real page. */
function clearDraft() {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.L1_PAIRING_DRAFT);
  } catch {
    // Nothing was kept.
  }
}

const groups = Object.entries(
  Object.groupBy(STATES, (state) => {
    if (state.link) return "Pairing link";
    if (state.down) return "Network error";
    return state.wallet === WALLET
      ? "Connected as Wallet A"
      : "Connected as a Safe";
  })
);

const names = {
  [WALLET]: "Wallet A",
  [SAFE]: "Safe",
  [SAFE_BOTH]: "Safe",
  [OTHER]: "Wallet B",
  [VOTER]: "Wallet C",
};

function claimOn(state: PrototypeState, chain: Side) {
  if (state.down === chain) return "Read failed";
  const claim = state.claims.find((c) => c.on === chain);
  if (!claim) return <span className="text-muted-foreground/60">—</span>;

  return `${names[claim.by]} → ${names[claim.names]}`;
}

const columns = "grid grid-cols-[1.45fr_1fr_1fr] items-center gap-2 px-3";

function ScenarioPicker({
  current,
  onPick,
}: {
  current: PrototypeState;
  onPick: (state: PrototypeState) => void;
}) {
  return (
    <>
      <div className="lg:hidden">
        <label className="block text-sm font-medium">
          Scenario
          <select
            className="mt-1.5 h-10 w-full rounded-md border bg-background px-2 text-foreground focus-visible:outline-ring"
            value={current.id}
            onChange={(event) =>
              onPick(STATES.find((s) => s.id === event.target.value)!)
            }
          >
            {groups.map(([group, states]) => (
              <optgroup key={group} label={group}>
                {states.map((state) => (
                  <option key={state.id} value={state.id}>
                    {state.name}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <p className="mt-1.5 text-sm text-muted-foreground">{current.label}</p>
      </div>
      <div className="hidden lg:block">
        <div className="mb-2 space-y-1 text-xs text-muted-foreground">
          <p>
            <strong className="font-medium text-foreground">
              Arbitrum One
            </strong>{" "}
            · A → B means A chose B to vote on A’s behalf.
          </p>
          <p>
            <strong className="font-medium text-foreground">Ethereum</strong> ·
            A → B means A wants to use B’s voting power.
          </p>
        </div>
        <ChoiceList
          label="Registration scenario"
          testId="proto-scenarios"
          value={current.id}
        >
          <div
            className={`${columns} bg-muted/50 py-2 text-xs font-medium text-muted-foreground`}
          >
            <span>Scenario</span>
            <span className="flex items-center gap-1.5">
              <ChainLogo chain="arbitrum" /> Arbitrum One
            </span>
            <span className="flex items-center gap-1.5">
              <ChainLogo chain="ethereum" /> Ethereum
            </span>
          </div>
          {groups.map(([group, states]) => (
            <div key={group} role="group" aria-label={group} className="pb-1">
              <h2 className="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground">
                {group}
              </h2>
              {states.map((state) => {
                const selected = state.id === current.id;
                return (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={`${state.name}. ${state.label}`}
                    title={state.label}
                    key={state.id}
                    data-testid={`proto-state-${state.id}`}
                    className={`${columns} min-h-8 w-full text-left text-[13px] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${selected ? "bg-primary/15 text-primary" : "hover:bg-accent"}`}
                    onClick={() => onPick(state)}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <span
                        aria-hidden
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${selected ? "border-primary bg-primary text-background" : "border-muted-foreground/50"}`}
                      >
                        {selected && (
                          <Check className="h-3 w-3" strokeWidth={3} />
                        )}
                      </span>
                      {state.name}
                    </span>
                    <span className="text-xs">
                      {claimOn(state, "arbitrum")}
                    </span>
                    <span className="text-xs">
                      {claimOn(state, "ethereum")}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </ChoiceList>
      </div>
    </>
  );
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
  return (
    <div className="mx-auto grid max-w-3xl grid-cols-1 items-start gap-6 px-1.5 py-6 min-[360px]:px-3 sm:px-6 lg:max-w-[83rem] lg:grid-cols-[minmax(28rem,1fr)_minmax(0,48rem)]">
      <section className="min-w-0 space-y-3 rounded-xl border bg-card/30 p-3 sm:p-4">
        <div>
          <h1 className="flex items-center gap-2 font-semibold">
            <FlaskConical className="h-4 w-4 text-amber-400" aria-hidden />
            Registration prototype
          </h1>
          <p className="mt-1 text-xs text-muted-foreground">
            Simulated chain data. Nothing is signed or sent.
          </p>
        </div>
        <fieldset>
          <legend className="mb-2 text-sm font-medium">
            Wallet voting power · 100M ARB
          </legend>
          <div className="grid grid-cols-3 gap-1.5">
            {HOLDINGS.map(({ id, label }) => (
              <Button
                key={id}
                size="sm"
                data-testid={`proto-holding-${id}`}
                aria-pressed={picked.holding === id}
                variant="outline"
                className="h-auto min-h-10 whitespace-normal text-balance px-1.5 py-1.5 text-xs aria-pressed:border-primary/60 aria-pressed:bg-primary/15 aria-pressed:text-primary"
                onClick={() => pick(picked.state, id)}
              >
                {label}
              </Button>
            ))}
          </div>
        </fieldset>
        <ScenarioPicker
          current={picked.state}
          onPick={(state) => pick(state, picked.holding)}
        />
      </section>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <StatePage
          key={picked.run}
          state={picked.state}
          holding={picked.holding}
        />
      </div>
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
