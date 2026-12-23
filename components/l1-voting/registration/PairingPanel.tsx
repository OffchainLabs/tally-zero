import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { useId, useRef, useState } from "react";
import { getAddress, isAddressEqual, zeroAddress } from "viem";

import { chainName } from "@/components/l1-voting/ChainLogo";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useAddressFormat } from "@/lib/address-format";
import { signsWithOwnKey } from "@/lib/l1-voting/pairing";
import { cn } from "@/lib/utils";

import { addressProblem, PairingChoices } from "./PairingChoices";
import { PairingSummary } from "./PairingSummary";
import { registrationPowerSummary } from "./PowerSummary";
import { SafeRegistrationTiming } from "./StepInfo";
import { type Side } from "./use-pairing-draft";
import { type Registration, useSafeOwners } from "./use-registration";
import { ChoiceRow } from "./VotingChoice";

export function PairingPanel({ registration }: { registration: Registration }) {
  const { draft, actions, safe, arbitrumIsWallet, ethereumIsWallet, status } =
    registration;
  const { arbitrum, ethereum, address, ownEthereumCode } = draft;
  const format = useAddressFormat();
  const panelId = useId();
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const advancedRef = useRef<HTMLButtonElement>(null);
  const arbSafe = !!safe.owners?.length;
  const ethContract =
    ownEthereumCode.isSuccess && !signsWithOwnKey(ownEthereumCode.data);
  const ethereumOwners = safe.ethereumOwners;
  const ethSafe = !!ethereumOwners.data?.length;
  const sameEOA =
    arbitrumIsWallet &&
    ethereumIsWallet &&
    status === "same" &&
    ownEthereumCode.isSuccess &&
    !ethContract;
  // Conflicting claims need the full explanation and replacement choices.
  const safePair =
    !draft.unavailableSide &&
    (arbitrumIsWallet || ethereumIsWallet) &&
    arbSafe &&
    ethSafe &&
    !!arbitrum &&
    !!ethereum &&
    !!draft.pairing &&
    (!draft.pairing.arbitrumNames ||
      isAddressEqual(draft.pairing.arbitrumNames, ethereum)) &&
    (!draft.pairing.ethereumNames ||
      isAddressEqual(draft.pairing.ethereumNames, arbitrum));
  const missing =
    !ethereum && arbitrumIsWallet && arbSafe
      ? "ethereum"
      : !arbitrum && ethereumIsWallet && ethSafe
        ? "arbitrum"
        : null;
  const guided = sameEOA || safePair || !!missing;
  // The guided views where this wallet picks its source point to the addresses that named it.
  const reviewNamedBy =
    (sameEOA || missing === "arbitrum") &&
    registration.suggestions.namedBy.length > 0;
  // Existing mixed pairs and links open with their actual choices visible.
  // The user can always override the default without confirming a pair.
  const checking =
    draft.ownArbitrumCode.isPending ||
    ownEthereumCode.isPending ||
    safe.ownersLoading ||
    ethereumOwners.isLoading ||
    (!!arbitrum && !!ethereum && !draft.pairing && !draft.pairingError);
  const open =
    !!draft.choosing ||
    (expanded ?? (!guided && (!checking || registration.mode === "other")));
  // Once open, it stays open while a newly picked pair is read: closing it would take the picked
  // row, and the keyboard focus on it, off the page.
  if (open && expanded === null) setExpanded(true);
  const { current, afterThis } = registrationPowerSummary(registration, format);

  return (
    <>
      {!open && guided ? (
        missing ? (
          <SafeAddress
            key={missing}
            registration={registration}
            side={missing}
            sameAddress={missing === "ethereum" && ethSafe}
          />
        ) : (
          <PairingSummary registration={registration} safes={safePair} />
        )
      ) : (
        current
      )}
      {!open && !guided && !checking && (
        <dl className="grid gap-3 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
          <ChoiceRow label="Voting power from">
            {registration.A ?? "Choose an Arbitrum One address"}
          </ChoiceRow>
          <ChoiceRow label="Voting wallet">
            {ethereum === zeroAddress
              ? "Remove voting wallet"
              : (registration.E ?? "Choose an Ethereum address")}
          </ChoiceRow>
          {afterThis && <ChoiceRow label="After this">{afterThis}</ChoiceRow>}
        </dl>
      )}
      {reviewNamedBy && !open && (
        <div className="text-sm" data-testid="l1-reg-named-by-summary">
          <button
            type="button"
            className="underline underline-offset-2"
            aria-expanded={open}
            aria-controls={panelId}
            disabled={actions.busy}
            onClick={() => {
              setExpanded(true);
              // This button goes once Advanced opens, so focus moves to the Advanced toggle.
              advancedRef.current?.focus();
            }}
          >
            Review Arbitrum One addresses naming this wallet (
            {registration.suggestions.namedBy.length})
          </button>
          <p className="text-xs text-muted-foreground">
            Anyone can name this wallet. Verify the source before choosing it.
          </p>
        </div>
      )}
      <div className="space-y-3">
        <button
          ref={advancedRef}
          type="button"
          data-testid="l1-reg-advanced"
          aria-expanded={open}
          aria-controls={panelId}
          disabled={actions.busy}
          onClick={() => {
            if (open && draft.choosing) draft.cancelChoice(draft.choosing);
            setExpanded(!open);
          }}
          className="flex w-full items-center gap-2 rounded-md border border-border/70 px-3 py-2.5 text-left text-sm hover:bg-accent focus-visible:outline-ring disabled:opacity-50"
        >
          <SlidersHorizontal
            className="h-4 w-4 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <span className="flex flex-1 flex-wrap items-baseline gap-x-2">
            <span className="font-medium">Advanced</span>
            <span className="text-xs text-muted-foreground">
              Change the voting wallet or voting power source
            </span>
          </span>
          <ChevronDown
            className={cn(
              "h-4 w-4 shrink-0 transition-transform",
              open && "rotate-180"
            )}
            aria-hidden
          />
        </button>
        <div id={panelId} hidden={!open}>
          {open && (
            <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-[9rem_minmax(0,1fr)]">
              <PairingChoices registration={registration} />
              {draft.plan.canChooseMethod && !draft.choosing && (
                <ChoiceRow label="Authorization">
                  <fieldset className="space-y-2">
                    <legend className="sr-only">
                      How to authorize the Ethereum voting wallet
                    </legend>
                    {(["signature", "register"] as const).map((method) => {
                      const sign = method === "signature";
                      const selected = draft.plan.bySignature === sign;
                      return (
                        <label
                          key={method}
                          className={cn(
                            "flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm",
                            selected
                              ? "border-primary/60 bg-primary/5"
                              : "border-border/70 hover:bg-accent"
                          )}
                        >
                          <input
                            type="radio"
                            name={panelId}
                            disabled={actions.busy}
                            className="mt-1 shrink-0 accent-[hsl(var(--primary))]"
                            data-testid={`l1-reg-method-${method}`}
                            checked={selected}
                            onChange={() => draft.selectMethod(method)}
                          />
                          <span>
                            <span className="block font-medium">
                              {sign
                                ? "Sign when voting"
                                : "Register a voting wallet"}
                            </span>
                            <span className="mt-1 block text-xs text-muted-foreground">
                              {sign
                                ? "Authorize each new snapshot with a signature. No Arbitrum One transaction."
                                : "Register once on Arbitrum One so the voting wallet can use future snapshots without a new authorization each time."}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </fieldset>
                </ChoiceRow>
              )}
              {afterThis && (
                <ChoiceRow label="After this">
                  <div data-testid="l1-reg-after">{afterThis}</div>
                </ChoiceRow>
              )}
            </dl>
          )}
        </div>
      </div>
    </>
  );
}

/** A Safe with no selected counterpart can use another Safe without opening
 * the general wallet editor. The normal review and consent steps still apply. */
function SafeAddress({
  registration,
  side,
  sameAddress,
}: {
  registration: Registration;
  side: Side;
  sameAddress: boolean;
}) {
  const { draft, pair, actions } = registration;
  const [input, setInput] = useState("");
  const value = input.trim();
  const problem = addressProblem(value, false);
  const candidate = value && !problem ? getAddress(value) : null;
  const owners = useSafeOwners(
    side === "ethereum" ? draft.l1 : draft.l2,
    side,
    candidate
  );
  const canSelect =
    !!candidate && owners.isSuccess && !!owners.data.length && !actions.busy;
  const network = chainName(side);
  return (
    <div className="space-y-3" data-testid="l1-reg-safe-setup">
      <div>
        <h2 className="font-semibold">Pair with a Safe on {network}</h2>
        <SafeRegistrationTiming />
        <p className="mt-1 text-sm text-muted-foreground">
          {side === "arbitrum"
            ? "Choose the Arbitrum One Safe whose voting power this Ethereum Safe will use. Its signers must approve the pairing on Arbitrum One. For any other Arbitrum One address, open Advanced."
            : "Choose the Ethereum Safe that casts this Safe's votes. For any other Ethereum wallet, open Advanced."}
        </p>
        <p className="mt-2 break-all font-mono text-xs">
          {side === "ethereum" ? "Arbitrum One" : "Ethereum"} Safe ·{" "}
          {draft.address}
        </p>
      </div>
      {sameAddress && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-auto whitespace-normal"
          disabled={actions.busy}
          onClick={() => draft.edit({ ...pair, ethereum: draft.address })}
        >
          Use the same Safe address on Ethereum
        </Button>
      )}
      <form
        className="space-y-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSelect) draft.edit({ ...pair, [side]: candidate });
        }}
      >
        <label className="block text-sm font-medium">
          {network} Safe address
          <Input
            className="mt-1.5 font-mono"
            placeholder="0x…"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            disabled={actions.busy}
          />
        </label>
        <div className="text-xs text-muted-foreground" role="status">
          {problem ? (
            problem
          ) : owners.isLoading ? (
            "Checking the Safe…"
          ) : owners.isError ? (
            <span>
              Couldn’t check this address.{" "}
              <button
                type="button"
                className="underline"
                onClick={() => void owners.refetch()}
              >
                Try again
              </button>
            </span>
          ) : candidate && !owners.data?.length ? (
            `No Safe found at this address on ${network}. Use Advanced for another wallet type.`
          ) : null}
        </div>
        <Button size="sm" type="submit" disabled={!canSelect}>
          Review pairing
        </Button>
      </form>
    </div>
  );
}
