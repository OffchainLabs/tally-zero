import { Check } from "lucide-react";
import { type ReactNode } from "react";
import {
  type Address,
  getAddress,
  isAddress,
  isAddressEqual,
  zeroAddress,
} from "viem";

import { ChainLogo } from "@/components/l1-voting/ChainLogo";
import { AddressName } from "@/components/l1-voting/registration/AddressName";
import {
  Choice,
  ChoiceList,
  ChoiceRow,
} from "@/components/l1-voting/registration/VotingChoice";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { signsWithOwnKey } from "@/lib/l1-voting/pairing";

import {
  NAMED_BY_SHOWN,
  NAMED_THIS_WALLET,
  type Side,
} from "./use-pairing-draft";
import type { Registration } from "./use-registration";

export function PairingChoices({
  registration,
}: {
  registration: Registration;
}) {
  const {
    draft,
    pair,
    safe,
    power,
    todayInfo,
    suggestions,
    actions,
    arbitrumIsWallet,
    mode,
    inputOpen,
    claim,
    E,
    A,
    fmt,
    delegation,
  } = registration;
  const { address, arbitrum, ethereum, pairing } = draft;
  const chooser = (side: Side) => {
    const value = draft.typed.trim();
    const invalid = value !== "" && !isAddress(value);
    const submit = () => {
      // While a wallet prompt is open the pair stays the one it was opened for.
      if (!isAddress(value) || actions.busy) return;
      draft.edit({ ...pair, [side]: getAddress(value) });
      draft.setChoosing(null);
      draft.setTyped("");
    };
    const testId = side === "arbitrum" ? "l1-reg-delegate" : "l1-reg-l1-voter";
    return (
      <form
        className="mt-2 space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="flex flex-wrap gap-2">
          <Input
            aria-label={
              side === "arbitrum"
                ? "Arbitrum One address that holds the voting power"
                : "Ethereum address that votes with it"
            }
            data-testid={`${testId}-input`}
            type="text"
            placeholder="0x..."
            value={draft.typed}
            aria-invalid={invalid}
            onChange={(e) => draft.setTyped(e.target.value)}
            className="min-w-0 flex-1 font-mono text-sm"
            autoFocus
          />
          <Button
            type="submit"
            size="sm"
            data-testid={`${testId}-continue`}
            disabled={!isAddress(value) || !!actions.busy}
          >
            Continue
          </Button>
          {(pair[side] !== "" || (side === "ethereum" && draft.restorable)) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => draft.cancelChoice(side)}
            >
              Cancel
            </Button>
          )}
        </div>
        {invalid && (
          <p className="text-xs text-destructive">Enter a full address.</p>
        )}
        {side === "ethereum" && arbitrumIsWallet && !!safe.owners?.length && (
          <p className="text-xs text-muted-foreground">
            To remove the Ethereum address this Safe names, enter{" "}
            <code>{zeroAddress}</code>.
          </p>
        )}
      </form>
    );
  };

  // Voting power from, for a wallet that votes: its own, what it uses today, addresses that named
  // it, and the pair's Arbitrum One side.
  type SourceOption = {
    address: Address;
    label: ReactNode;
    tags: { text: string; strong?: boolean }[];
    sub?: ReactNode;
    warn?: boolean;
  };
  const sources: SourceOption[] = [];
  const addSource = (
    a: Address,
    label: ReactNode,
    tag?: { text: string; strong?: boolean },
    extra?: Pick<SourceOption, "sub" | "warn">
  ) => {
    const found = sources.find((o) => isAddressEqual(o.address, a));
    if (found) {
      if (tag && !found.tags.some((t) => t.text === tag.text))
        found.tags.push(tag);
      Object.assign(found, extra ?? {});
      return;
    }
    sources.push({ address: a, label, tags: tag ? [tag] : [], ...extra });
  };
  const current = { text: "Current", strong: true };
  const nameOf = (a: Address) => (
    <AddressName address={a} on="arbitrum" link={false} />
  );
  if (mode === "voter") {
    addSource(
      address,
      "Your own voting power",
      todayInfo.ethereumToday?.own ? current : undefined,
      {
        sub:
          power.ownVotes === BigInt(0)
            ? "None on Arbitrum One"
            : delegation.selfDelegated === undefined ||
                delegation.fromOthers === undefined
              ? undefined
              : delegation.fromOthers === BigInt(0)
                ? "All of it from ARB you hold"
                : delegation.selfDelegated === BigInt(0)
                  ? "All of it delegated to you by other holders"
                  : `${fmt(delegation.selfDelegated)} you hold + ${fmt(delegation.fromOthers)} delegated to you by others`,
      }
    );
    // "Current" here comes from this wallet's own claim on Ethereum, which the source never agreed
    // to. Its line says so, unless the source names this wallet on Arbitrum One.
    if (todayInfo.ethereumToday && !todayInfo.ethereumToday.own)
      addSource(
        todayInfo.ethereumToday.source,
        nameOf(todayInfo.ethereumToday.source),
        todayInfo.ethereumToday.counts === undefined ? undefined : current,
        todayInfo.ethereumToday.counts === false
          ? {
              sub: todayInfo.todaySigns
                ? "This wallet names it on Ethereum, but it names another wallet on Arbitrum One, so votes count only on proposals it signs for."
                : "Doesn't count today: this wallet names it on Ethereum, but it doesn't name this wallet on Arbitrum One.",
              warn: true,
            }
          : todayInfo.todayStatus === "signing"
            ? {
                sub: "This wallet names it on Ethereum. It names nobody on Arbitrum One, so votes count only on proposals it signs for.",
              }
            : undefined
      );
    for (const a of suggestions.shownNamedBy)
      addSource(a, nameOf(a), { text: NAMED_THIS_WALLET });
    if (arbitrum && !arbitrumIsWallet) {
      addSource(arbitrum, nameOf(arbitrum));
      if (
        pairing?.arbitrumNames &&
        isAddressEqual(pairing.arbitrumNames, address)
      )
        addSource(arbitrum, nameOf(arbitrum), { text: NAMED_THIS_WALLET });
    }
  }
  const votesOf = (a: Address) =>
    isAddressEqual(a, address)
      ? power.ownVotes
      : arbitrum && isAddressEqual(a, arbitrum)
        ? power.votingPower
        : todayInfo.ethereumToday &&
            isAddressEqual(a, todayInfo.ethereumToday.source)
          ? power.todayVotes
          : (suggestions.powers?.get(a) ?? suggestions.fallback.get(a));
  // Addresses that named this wallet and aren't listed yet.
  const hiddenNamedBy = suggestions.namedBy.filter(
    (a) => !sources.some((o) => isAddressEqual(o.address, a))
  ).length;

  const existingDelegation = delegation.alreadyDelegated ? (
    <p
      className="mt-3 flex gap-2 text-sm"
      data-testid="l1-reg-existing-delegation"
    >
      <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" aria-hidden />
      <span>
        The {fmt(delegation.delegatedToArbitrum)} you already delegate to {A} is
        included in its voting power.
      </span>
    </p>
  ) : null;

  // A holder can pick its current voter, itself when it can sign, or a different wallet.
  type VoterOption = {
    address: Address | null;
    label: ReactNode;
    tags: { text: string; strong?: boolean }[];
    sub?: ReactNode;
  };
  const voters: VoterOption[] = [];
  const addVoter = (option: VoterOption) => {
    const found = voters.find((o) =>
      o.address === null || option.address === null
        ? o.address === option.address
        : isAddressEqual(o.address, option.address)
    );
    if (found) {
      for (const tag of option.tags)
        if (!found.tags.some((t) => t.text === tag.text)) found.tags.push(tag);
      return;
    }
    voters.push(option);
  };
  const holderSigns =
    arbitrumIsWallet &&
    draft.ownArbitrumCode.isSuccess &&
    signsWithOwnKey(draft.ownArbitrumCode.data);
  if (mode === "holder" && arbitrum) {
    if (holderSigns)
      addVoter({
        address,
        label: "This wallet itself",
        tags:
          (!claim.arbitrumNamesNow ||
            isAddressEqual(claim.arbitrumNamesNow, address)) &&
          !draft.ownNamesOtherOnEthereum &&
          !claim.arbitrumClaimFailed
            ? [current]
            : [],
        sub: "It votes on Ethereum from itself.",
      });
    else if (!claim.arbitrumNamesNow && draft.ownArbitrumCode.isSuccess)
      addVoter({
        address: null,
        label: "None yet",
        tags: claim.arbitrumClaimFailed ? [] : [current],
        sub: "Its voting power isn't used on Ethereum.",
      });
    // A contract with code on Ethereum too can name its own address there.
    if (
      !holderSigns &&
      draft.ownArbitrumCode.isSuccess &&
      draft.ownEthereumCode.isSuccess &&
      !signsWithOwnKey(draft.ownEthereumCode.data)
    )
      addVoter({ address, label: "This address on Ethereum", tags: [] });
    if (claim.arbitrumNamesNow)
      addVoter({
        address: claim.arbitrumNamesNow,
        label: (
          <AddressName
            address={claim.arbitrumNamesNow}
            on="ethereum"
            link={false}
          />
        ),
        tags: [current],
      });
    if (ethereum)
      addVoter({
        address: ethereum,
        label:
          ethereum === zeroAddress ? (
            "None (removes it)"
          ) : (
            <AddressName address={ethereum} on="ethereum" link={false} />
          ),
        tags: [],
      });
  }
  const selectVoter = (a: Address | null) => {
    draft.setChoosing(null);
    draft.setTyped("");
    if (!arbitrum) return;
    // The row already selected changes nothing, so a link's pair keeps its notice.
    if (a ? !!ethereum && isAddressEqual(a, ethereum) : !ethereum) return;
    // A wallet with its own key votes as itself. A contract naming its own address still has a step
    // on each chain, so its pair is kept like any other.
    if (a && holderSigns && isAddressEqual(a, address))
      return draft.selectOwn();
    draft.edit({ arbitrum, ethereum: a ?? "" });
  };
  const selectSource = (a: Address) => {
    draft.setChoosing(null);
    draft.setTyped("");
    if (arbitrum && isAddressEqual(a, arbitrum)) return;
    if (isAddressEqual(a, address)) return draft.selectOwn();
    draft.edit({ arbitrum: a, ethereum: address });
  };

  return (
    <>
      {mode === "voter" ? (
        <>
          <ChoiceRow label="Voting wallet">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <ChainLogo chain="ethereum" />
              <span data-testid="l1-reg-l1-voter" data-value={ethereum!}>
                {E}
              </span>
              <button
                type="button"
                data-testid="l1-reg-l1-voter-change"
                title="Let another Ethereum wallet vote with the voting power picked below"
                className="ml-auto text-xs text-muted-foreground underline"
                onClick={draft.changeVoter}
                disabled={!!actions.busy}
              >
                Change
              </button>
            </div>
          </ChoiceRow>
          <ChoiceRow label="Voting power from">
            <ChoiceList
              label="Voting power from"
              testId="l1-reg-delegate"
              value={arbitrum ?? ""}
            >
              {sources.map((o) => {
                const selected =
                  draft.choosing !== "arbitrum" &&
                  !!arbitrum &&
                  isAddressEqual(o.address, arbitrum);
                const votes = votesOf(o.address);
                return (
                  <Choice
                    key={o.address}
                    data-testid="l1-reg-source"
                    data-arbitrum={o.address}
                    selected={selected}
                    onSelect={() => selectSource(o.address)}
                    chain="arbitrum"
                    label={o.label}
                    amount={votes === undefined ? undefined : fmt(votes)}
                    tags={o.tags}
                    sub={o.sub}
                    warn={o.warn}
                    disabled={!!actions.busy}
                    explorer={
                      isAddressEqual(o.address, address)
                        ? undefined
                        : { address: o.address, on: "arbitrum" }
                    }
                  >
                    {selected && !isAddressEqual(o.address, address)
                      ? existingDelegation
                      : null}
                  </Choice>
                );
              })}
              <Choice
                data-testid="l1-reg-delegate-change"
                selected={draft.choosing === "arbitrum"}
                onSelect={() => draft.choose("arbitrum")}
                chain="arbitrum"
                label="Another Arbitrum One address…"
                disabled={!!actions.busy}
              >
                {draft.choosing === "arbitrum" && chooser("arbitrum")}
              </Choice>
            </ChoiceList>
            {sources.some((o) =>
              o.tags.some((t) => t.text === NAMED_THIS_WALLET)
            ) && (
              <p
                className="mt-1.5 text-xs text-muted-foreground"
                data-testid="l1-reg-named-by-note"
              >
                &quot;{NAMED_THIS_WALLET}&quot; proves nothing: any Arbitrum One
                address can name any Ethereum address. Pick one only if you know
                who runs it.
              </p>
            )}
            {hiddenNamedBy > 0 && (
              <button
                type="button"
                data-testid="l1-reg-named-by-more"
                className="mt-1.5 text-xs text-muted-foreground underline"
                onClick={() => draft.setNamedByShown((n) => n + NAMED_BY_SHOWN)}
              >
                Show more ({hiddenNamedBy} not shown)
              </button>
            )}
          </ChoiceRow>
        </>
      ) : mode === "holder" ? (
        <>
          <ChoiceRow label="Voting power from">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <ChainLogo chain="arbitrum" />
              <span data-testid="l1-reg-delegate" data-value={arbitrum!}>
                {A}
              </span>
              <span className="ml-auto font-semibold">
                {fmt(power.votingPower)}
              </span>
            </div>
          </ChoiceRow>
          <ChoiceRow label="Voting wallet">
            <ChoiceList
              label="Voting wallet"
              testId="l1-reg-l1-voter"
              value={ethereum ?? ""}
            >
              {voters.map((o) => {
                const selected =
                  draft.choosing !== "ethereum" &&
                  (o.address === null
                    ? !ethereum
                    : !!ethereum && isAddressEqual(o.address, ethereum));
                return (
                  <Choice
                    key={o.address ?? "none"}
                    data-testid="l1-reg-voter"
                    data-ethereum={o.address ?? ""}
                    selected={selected}
                    onSelect={() => selectVoter(o.address)}
                    chain="ethereum"
                    label={o.label}
                    tags={o.tags}
                    sub={o.sub}
                    disabled={!!actions.busy}
                    explorer={
                      o.address === null ||
                      o.address === zeroAddress ||
                      isAddressEqual(o.address, address)
                        ? undefined
                        : { address: o.address, on: "ethereum" }
                    }
                  />
                );
              })}
              <Choice
                data-testid="l1-reg-l1-voter-change"
                selected={draft.choosing === "ethereum"}
                onSelect={() => draft.choose("ethereum")}
                chain="ethereum"
                label="Another Ethereum address…"
                disabled={!!actions.busy}
              >
                {draft.choosing === "ethereum" && chooser("ethereum")}
              </Choice>
            </ChoiceList>
          </ChoiceRow>
        </>
      ) : (
        (["arbitrum", "ethereum"] as const).map((side) => {
          const value = side === "arbitrum" ? arbitrum : ethereum;
          const testId =
            side === "arbitrum" ? "l1-reg-delegate" : "l1-reg-l1-voter";
          return (
            <ChoiceRow
              key={side}
              label={
                side === "arbitrum" ? "Voting power from" : "Voting wallet"
              }
            >
              {inputOpen(side) ? (
                chooser(side)
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <ChainLogo chain={side} />
                  <span data-testid={testId} data-value={value ?? ""}>
                    {value === zeroAddress ? (
                      "None (removes it)"
                    ) : value ? (
                      <AddressName address={value} on={side} />
                    ) : (
                      "Not chosen yet"
                    )}
                  </span>
                  {side === "arbitrum" && (
                    <span className="ml-auto font-semibold">
                      {fmt(power.votingPower)}
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid={`${testId}-change`}
                    className={`${side === "ethereum" ? "ml-auto " : ""}text-xs text-muted-foreground underline`}
                    onClick={() => draft.choose(side)}
                    disabled={!!actions.busy}
                  >
                    Change
                  </button>
                </div>
              )}
            </ChoiceRow>
          );
        })
      )}
    </>
  );
}
