import { Check, Vault, Wallet } from "lucide-react";

import { ChainLogo } from "@/components/l1-voting/ChainLogo";
import { ChoiceList } from "@/components/l1-voting/registration/VotingChoice";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils";

import type { Side } from "./fake-chain";
import {
  ADVANCED_STATES,
  OTHER,
  type PrototypeState,
  SAFE,
  SAFE_BOTH,
  SAFE_STAGES,
  SAME_EOA,
  VOTER,
  WALLET,
} from "./states";

const groups = Object.entries(
  Object.groupBy(ADVANCED_STATES, (state) => {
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

function SelectionMark({ selected }: { selected: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
        selected
          ? "border-primary bg-primary text-background"
          : "border-muted-foreground/50"
      )}
    >
      {selected && <Check className="h-3 w-3" strokeWidth={3} />}
    </span>
  );
}

export function AdvancedScenarios({
  current,
  onPick,
}: {
  current?: PrototypeState;
  onPick: (state: PrototypeState) => void;
}) {
  return (
    <>
      <div className="lg:hidden">
        <label className="block text-sm font-medium">
          Scenario
          <select
            className="mt-1.5 h-10 w-full rounded-md border bg-background px-2 text-foreground focus-visible:outline-ring"
            value={current?.id ?? ""}
            onChange={(event) =>
              onPick(ADVANCED_STATES.find((s) => s.id === event.target.value)!)
            }
          >
            <option value="" disabled>
              Choose a scenario
            </option>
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
        {current && (
          <p className="mt-1.5 text-sm text-muted-foreground">
            {current.label}
          </p>
        )}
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
          value={current?.id ?? ""}
        >
          <div
            className={cn(
              columns,
              "bg-muted/50 py-2 text-xs font-medium text-muted-foreground"
            )}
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
                const selected = state === current;
                return (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={`${state.name}. ${state.label}`}
                    title={state.label}
                    key={state.id}
                    data-testid={`proto-state-${state.id}`}
                    className={cn(
                      columns,
                      "min-h-8 w-full text-left text-[13px] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      selected
                        ? "bg-primary/15 text-primary"
                        : "hover:bg-accent"
                    )}
                    onClick={() => onPick(state)}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <SelectionMark selected={selected} />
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

/** Keep secondary simulation controls compact above the preview on small screens. */
export function Options({
  label,
  items,
}: {
  label: string;
  items: {
    label: string;
    selected: boolean;
    onPick: () => void;
    testId?: string;
  }[];
}) {
  return (
    <>
      <label className="flex items-center justify-between gap-2 text-xs font-medium sm:hidden">
        {label}
        <select
          className="h-9 w-[55%] rounded-md border bg-background px-1 text-foreground focus-visible:outline-ring"
          value={items.findIndex((item) => item.selected)}
          onChange={(event) => items[Number(event.target.value)]!.onPick()}
        >
          {items.map((item, index) => (
            <option value={index} key={item.label}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="hidden sm:block">
        <legend className="mb-2 text-sm font-medium">{label}</legend>
        <div className="grid auto-cols-fr grid-flow-col gap-1.5">
          {items.map((item) => (
            <Button
              key={item.label}
              variant="outline"
              size="sm"
              className="h-auto min-h-10 whitespace-normal text-balance px-1.5 py-1.5 text-xs aria-pressed:border-primary/60 aria-pressed:bg-primary/15 aria-pressed:text-primary"
              data-testid={item.testId}
              aria-pressed={item.selected}
              onClick={item.onPick}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </fieldset>
    </>
  );
}

export function CommonPairings({
  current,
  onPick,
}: {
  current: PrototypeState;
  onPick: (state: PrototypeState) => void;
}) {
  const safes = current.safes;
  const stages =
    safes && safes.arbitrum === safes.ethereum
      ? SAFE_STAGES.same
      : SAFE_STAGES.different;
  const options = [
    {
      id: "safe",
      icon: Vault,
      name: "Safe ↔ Safe",
      description: "A Safe on each network",
      state: SAFE_STAGES.different[0]!,
      selected: !!safes,
    },
    {
      id: "eoa",
      icon: Wallet,
      name: "Same EOA",
      description: "One address on both networks",
      state: SAME_EOA,
      selected: current === SAME_EOA,
    },
  ];
  return (
    <div className="space-y-2 sm:space-y-4">
      <div>
        <h2 className="mb-2 hidden text-sm font-medium sm:block">
          Wallet pairing
        </h2>
        <ChoiceList
          label="Wallet pairing"
          testId="proto-pairings"
          value={options.find((o) => o.selected)?.id ?? ""}
        >
          {options.map(
            ({ id, icon: Icon, name, description, state, selected }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-testid={
                  id === "safe" ? "proto-pair-safe" : "proto-state-nobody"
                }
                className="flex w-full items-center gap-3 px-3 py-2 text-left sm:py-3 first:rounded-t-md last:rounded-b-md hover:bg-accent focus-visible:outline-ring aria-checked:bg-primary/10"
                onClick={() => onPick(selected ? current : state)}
              >
                <Icon
                  aria-hidden
                  className={cn(
                    "h-5 w-5 shrink-0",
                    selected ? "text-primary" : "text-muted-foreground"
                  )}
                />
                <span className="flex-1">
                  <span className="block text-sm font-semibold">{name}</span>
                  <span className="block text-xs text-muted-foreground">
                    {description}
                  </span>
                </span>
                <SelectionMark selected={selected} />
              </button>
            )
          )}
        </ChoiceList>
      </div>
      {safes && (
        <>
          <Options
            label="Safe addresses"
            items={[SAFE_STAGES.different, SAFE_STAGES.same].map((choice) => ({
              label:
                choice === SAFE_STAGES.same
                  ? "Same address"
                  : "Different addresses",
              selected: stages === choice,
              onPick: () => onPick(choice[stages.indexOf(current)]!),
            }))}
          />
          <Options
            label="Registration stage"
            items={stages.map((state) => ({
              label: state.name,
              selected: state === current,
              onPick: () => onPick(state),
              testId: `proto-state-${state.id}`,
            }))}
          />
        </>
      )}
    </div>
  );
}
