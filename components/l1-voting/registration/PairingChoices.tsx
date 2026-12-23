import { Check } from "lucide-react";
import { type ReactNode } from "react";
import {
  type Address,
  getAddress,
  isAddress,
  isAddressEqual,
  zeroAddress,
} from "viem";

import { ChainLogo, chainName } from "@/components/l1-voting/ChainLogo";
import { AddressName } from "@/components/l1-voting/registration/AddressName";
import {
  Choice,
  ChoiceList,
  ChoiceRow,
} from "@/components/l1-voting/registration/VotingChoice";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { signsWithOwnKey } from "@/lib/l1-voting/pairing";
import { cn } from "@/lib/utils";

import { sourceOptions } from "./source-options";
import {
  NAMED_BY_SHOWN,
  NAMED_THIS_WALLET,
  type Side,
} from "./use-pairing-draft";
import type { Registration } from "./use-registration";

/**
 * Why a typed address can't be used, or null when it can, or when nothing is typed. The zero
 * address is a choice only for the Ethereum side of a pair, where it removes the address named.
 */
export function addressProblem(value: string, zeroAllowed: boolean) {
  if (value === "") return null;
  if (!isAddress(value))
    // 40 hex characters whose mixed case fails the checksum: a typo, or a letter in the wrong case.
    return isAddress(value, { strict: false })
      ? "This address doesn't match its checksum. Check it for a typo."
      : "Enter a full address.";
  return value === zeroAddress && !zeroAllowed
    ? "Enter a valid, nonzero address."
    : null;
}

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
    mode: pairMode,
    inputOpen,
    claim,
    E,
    A,
    fmt,
    delegation,
  } = registration;
  const { address, arbitrum, ethereum, pairing } = draft;
  // An Ethereum-only contract cannot act as a holder. Let it edit both addresses.
  const mode =
    arbitrumIsWallet && draft.unavailableSide === "arbitrum"
      ? "other"
      : pairMode;
  const idFor = (side: Side) =>
    side === "arbitrum" ? "l1-reg-delegate" : "l1-reg-l1-voter";
  const chooser = (side: Side) => {
    const value = draft.typed.trim();
    const problem = addressProblem(value, side === "ethereum");
    const usable = value !== "" && !problem;
    const submit = () => {
      // While a wallet prompt is open the pair stays the one it was opened for.
      if (!usable || actions.busy) return;
      draft.edit({ ...pair, [side]: getAddress(value) });
      draft.closeChoice();
    };
    const testId = idFor(side);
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
            aria-invalid={!!problem}
            onChange={(e) => draft.setTyped(e.target.value)}
            className="min-w-0 flex-1 font-mono text-sm"
            autoFocus
          />
          <Button
            type="submit"
            size="sm"
            data-testid={`${testId}-continue`}
            disabled={!usable || actions.busy}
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
        {problem && <p className="text-xs text-destructive">{problem}</p>}
        {/* For every contract on Arbitrum One, not only one whose owners were read as a Safe's. */}
        {side === "ethereum" &&
          arbitrumIsWallet &&
          draft.ownArbitrumCode.isSuccess &&
          !signsWithOwnKey(draft.ownArbitrumCode.data) && (
            <p className="text-xs text-muted-foreground">
              To remove the Ethereum address this{" "}
              {safe.owners?.length ? "Safe" : "contract"} names, enter{" "}
              <code>{zeroAddress}</code>.
            </p>
          )}
      </form>
    );
  };

  // Voting power from, for a wallet that votes: its own, what it uses today, addresses that named
  // it, and the pair's Arbitrum One side.
  type Tag = { text: string; strong?: boolean };
  type Option = {
    address: Address | null;
    label: ReactNode;
    tags: Tag[];
    sub?: ReactNode;
    warn?: boolean;
  };
  // A suggested address can also be current or typed. Keep the first label
  // and combine badges without moving the row under the user's cursor.
  const options: Option[] = [];
  function add(
    address: Address | null,
    label: ReactNode,
    tag?: Tag,
    extra?: Pick<Option, "sub" | "warn">
  ) {
    const found = options.find(
      (o) => o.address?.toLowerCase() === address?.toLowerCase()
    );
    if (!found) {
      options.push({ address, label, tags: tag ? [tag] : [], ...extra });
      return;
    }
    if (tag && !found.tags.some((t) => t.text === tag.text))
      found.tags.push(tag);
    Object.assign(found, extra);
  }
  const current = { text: "Current", strong: true };
  const nameOf = (a: Address) => (
    <AddressName address={a} on="arbitrum" link={false} />
  );
  if (mode === "voter") {
    if (!draft.ethereumOnly)
      add(
        address,
        "Your own voting power",
        todayInfo.ethereumToday?.own ? current : undefined,
        // A contract can't sign: its own voting power counts only on both chains, naming itself.
        todayInfo.ethereumToday?.own && todayInfo.ethereumToday.counts === false
          ? {
              sub: draft.contractOnEthereum
                ? "Doesn't count today: a contract can't sign for itself, and this one doesn't name itself on Arbitrum One."
                : "Doesn't count today: this contract is only deployed on Arbitrum One, so it can't vote on Ethereum.",
              warn: true,
            }
          : {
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
      add(
        todayInfo.ethereumToday.source,
        nameOf(todayInfo.ethereumToday.source),
        todayInfo.ethereumToday.counts === undefined ? undefined : current,
        todayInfo.ethereumToday.counts === false
          ? {
              sub: todayInfo.todaySigns
                ? "It names another wallet on Arbitrum One. Its signature can authorize this wallet only if it is recorded on Ethereum first."
                : "Doesn't count today: this wallet names it on Ethereum, but it doesn't name this wallet on Arbitrum One.",
              warn: true,
            }
          : todayInfo.todayStatus === "signing"
            ? {
                sub: "It hasn’t registered a voting wallet on Arbitrum One. It can sign for each new snapshot.",
              }
            : undefined
      );
    const sources = sourceOptions(
      suggestions.shownNamedBy,
      arbitrum,
      pairing?.arbitrumNames,
      address
    );
    // The current source has its own live read even when previewing another one.
    const currentSource = todayInfo.ethereumToday?.source;
    for (const { source, namesWallet } of sources) {
      const showClaim =
        currentSource && isAddressEqual(source, currentSource)
          ? todayInfo.todayStatus === "paired"
          : namesWallet;
      add(
        source,
        nameOf(source),
        showClaim ? { text: NAMED_THIS_WALLET } : undefined
      );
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
    (a) => !options.some((o) => o.address && isAddressEqual(o.address, a))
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
  const holderSigns =
    arbitrumIsWallet &&
    draft.ownArbitrumCode.isSuccess &&
    signsWithOwnKey(draft.ownArbitrumCode.data);
  if (mode === "holder" && arbitrum) {
    const currentVoter = claim.arbitrumNamesNow;
    // A claim that isn't read yet is not a claim that names nobody.
    const arbitrumRead =
      draft.ownArbitrumSide.isSuccess && !claim.arbitrumClaimFailed;
    if (holderSigns)
      add(
        address,
        "This wallet itself",
        arbitrumRead &&
          draft.ownEthereumSide.isSuccess &&
          (!currentVoter || isAddressEqual(currentVoter, address)) &&
          !draft.ownNamesOtherOnEthereum
          ? current
          : undefined,
        { sub: "It votes on Ethereum from itself." }
      );
    else if (!currentVoter && draft.ownArbitrumCode.isSuccess)
      add(null, "None yet", arbitrumRead ? current : undefined, {
        sub: "Its voting power isn't used on Ethereum.",
      });
    // A contract with code on Ethereum too can name its own address there.
    if (
      !holderSigns &&
      draft.ownArbitrumCode.isSuccess &&
      draft.ownEthereumCode.isSuccess &&
      !signsWithOwnKey(draft.ownEthereumCode.data)
    )
      add(address, "This address on Ethereum");
    const voterName = (a: Address) => (
      <AddressName address={a} on="ethereum" link={false} />
    );
    if (currentVoter) add(currentVoter, voterName(currentVoter), current);
    if (ethereum)
      add(
        ethereum,
        ethereum === zeroAddress ? "None (removes it)" : voterName(ethereum)
      );
  }

  const choices = (side: Side) => {
    const source = side === "arbitrum";
    const selected = source ? arbitrum : ethereum;
    const choosing = draft.choosing === side;
    const matches = (a: Address | null) =>
      a ? !!selected && isAddressEqual(a, selected) : !selected;
    function select(a: Address | null) {
      draft.closeChoice();
      // Selecting the existing row keeps a link's notice. A contract at
      // the same address still needs both claims, unlike an EOA.
      if (matches(a)) return;
      if (a && isAddressEqual(a, address) && (source || holderSigns))
        return draft.selectOwn();
      if (source && a) draft.edit({ arbitrum: a, ethereum: address });
      else if (arbitrum) draft.edit({ arbitrum, ethereum: a ?? "" });
    }
    return (
      <ChoiceList
        label={source ? "Voting power from" : "Voting wallet"}
        testId={idFor(side)}
        value={selected ?? ""}
      >
        {options.map(({ address: a, ...option }) => {
          const active = !choosing && matches(a);
          const other = a && !isAddressEqual(a, address);
          const votes = source && a ? votesOf(a) : undefined;
          return (
            <Choice
              {...option}
              key={a ?? "none"}
              data-testid={source ? "l1-reg-source" : "l1-reg-voter"}
              data-arbitrum={source ? (a ?? "") : undefined}
              data-ethereum={source ? undefined : (a ?? "")}
              selected={active}
              onSelect={() => select(a)}
              chain={side}
              amount={votes === undefined ? undefined : fmt(votes)}
              disabled={actions.busy}
              explorer={
                a && other && (source || a !== zeroAddress)
                  ? { address: a, on: side }
                  : undefined
              }
            >
              {source && active && other ? existingDelegation : null}
            </Choice>
          );
        })}
        <Choice
          data-testid={idFor(side) + "-change"}
          selected={choosing}
          onSelect={() => draft.choose(side)}
          chain={side}
          label={"Another " + chainName(side) + " address…"}
          disabled={actions.busy}
        >
          {choosing && chooser(side)}
        </Choice>
      </ChoiceList>
    );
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
              {/* A contract only on Ethereum has no voting power of its own for another wallet to
                  vote with: it picks a source first. */}
              {(arbitrum || !draft.ethereumOnly) && (
                <button
                  type="button"
                  data-testid="l1-reg-l1-voter-change"
                  aria-label="Change the Ethereum address"
                  title="Let another Ethereum wallet vote with the voting power picked below"
                  className="ml-auto text-xs text-muted-foreground underline"
                  onClick={draft.changeVoter}
                  disabled={actions.busy}
                >
                  Change
                </button>
              )}
            </div>
          </ChoiceRow>
          <ChoiceRow label="Voting power from">
            {choices("arbitrum")}
            {options.some((o) =>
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
              {registration.ethereumIsWallet && (
                <button
                  type="button"
                  className="text-xs underline underline-offset-2"
                  data-testid="l1-reg-change-source"
                  disabled={actions.busy}
                  onClick={() => registration.setChoosingSource(true)}
                >
                  Change voting power source
                </button>
              )}
            </div>
          </ChoiceRow>
          <ChoiceRow label="Voting wallet">{choices("ethereum")}</ChoiceRow>
        </>
      ) : (
        (["arbitrum", "ethereum"] as const).map((side) => {
          const value = side === "arbitrum" ? arbitrum : ethereum;
          const testId = idFor(side);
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
                    aria-label={
                      side === "arbitrum"
                        ? "Change the Arbitrum One address"
                        : "Change the Ethereum address"
                    }
                    className={cn(
                      side === "ethereum" && "ml-auto",
                      "text-xs text-muted-foreground underline"
                    )}
                    onClick={() => draft.choose(side)}
                    disabled={actions.busy}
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
