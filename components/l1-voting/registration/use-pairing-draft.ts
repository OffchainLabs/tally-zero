import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import {
  type Address,
  getAddress,
  isAddress,
  isAddressEqual,
  zeroAddress,
} from "viem";
import { useAccount, usePublicClient } from "wagmi";

import { l1VotingChainId, l2ChainId } from "@/config/chains";
import { STORAGE_KEYS } from "@/config/storage-keys";
import {
  useArbitrumCode,
  useClaim,
  useEthereumCode,
  useL1Pairing,
} from "@/hooks/use-l1-pairing";
import {
  type PairingMethod,
  registrationHref,
  registrationPlan,
  signsWithOwnKey,
} from "@/lib/l1-voting/pairing";
import { type PinnedDeployment } from "@/lib/l1-voting/trust";

export type Pair = {
  arbitrum: string;
  ethereum: string;
  method?: PairingMethod;
};
const validMethod = (value: unknown) =>
  value === "register" || value === "signature" ? value : undefined;
/** A pair kept in the session. `fromLink`: it came from a link and hasn't been edited since. */
type Draft = Pair & { fromLink?: true };

/**
 * Addresses that named this wallet listed before "Show more", most voting power first. Anyone can
 * name any address, so the list stays short.
 */
export const NAMED_BY_SHOWN = 3;
/** The tag on a source that names this wallet as its Ethereum address, a claim on Arbitrum One. */
export const NAMED_THIS_WALLET = "Names this wallet on Arbitrum One";

const asAddress = (value: string | null | undefined): Address | null =>
  value && isAddress(value) ? getAddress(value) : null;
// The pair being set up survives a wallet switch: pairing always needs both wallets.
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export const PairingSession = createContext<{
  storage: DraftStorage;
  connect: (address: Address, side: Side) => void;
} | null>(null);

function draftStore(storage?: DraftStorage) {
  function loadDraft(): Draft | null {
    try {
      const raw = (storage ?? sessionStorage).getItem(
        STORAGE_KEYS.L1_PAIRING_DRAFT
      );
      const parsed = raw ? (JSON.parse(raw) as Partial<Draft>) : null;
      // Each side is empty (still to fill in) or an address; anything else is a stale or edited
      // entry, and the page falls back to the wallet's own pair.
      const side = (value: unknown) =>
        typeof value === "string" && (value === "" || isAddress(value));
      return parsed && side(parsed.arbitrum) && side(parsed.ethereum)
        ? {
            arbitrum: parsed.arbitrum!,
            ethereum: parsed.ethereum!,
            method: validMethod(parsed.method),
            ...(parsed.fromLink === true && { fromLink: true }),
          }
        : null;
    } catch {
      return null;
    }
  }
  function saveDraft(pair: Pair, fromLink = false) {
    const draft: Draft = {
      arbitrum: pair.arbitrum,
      ethereum: pair.ethereum,
      method: pair.method,
      ...(fromLink && { fromLink: true }),
    };
    try {
      (storage ?? sessionStorage).setItem(
        STORAGE_KEYS.L1_PAIRING_DRAFT,
        JSON.stringify(draft)
      );
    } catch {
      // Private mode or storage full: the pair just isn't remembered.
    }
  }
  function clearDraft() {
    try {
      (storage ?? sessionStorage).removeItem(STORAGE_KEYS.L1_PAIRING_DRAFT);
    } catch {
      // Nothing to clear.
    }
  }

  return { loadDraft, saveDraft, clearDraft };
}

export type Side = "arbitrum" | "ethereum";

/** Read the wallet's own claims and keep the chosen pair across the switch to the second wallet. */
export function usePairingDraft(deployment: PinnedDeployment) {
  const session = useContext(PairingSession);
  const { loadDraft, saveDraft, clearDraft } = useMemo(
    () => draftStore(session?.storage),
    [session?.storage]
  );
  const { address: connected } = useAccount();
  const address = connected!;

  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const l1Id = l1VotingChainId();
  const l2Id = l2ChainId();
  const l1 = usePublicClient({ chainId: l1Id });
  const l2 = usePublicClient({ chainId: l2Id });

  // The wallet's own claims determine the default pair.
  const ownEthereumSide = useClaim(l1, deployment, "l1", address);
  const ownArbitrumSide = useClaim(l2, deployment, "l2", address);
  const ownArbitrumCode = useArbitrumCode(l2, address);
  // Its code on Ethereum: a contract there too (a Safe on both chains) can pair with itself.
  const ownEthereumCode = useEthereumCode(l1, address);
  // The pair on screen. One chosen by a link, an edit or an action is kept in the session, so it
  // survives the wallet switch pairing needs (this component remounts per wallet); otherwise the
  // pair follows the connected wallet's own claims.
  const [linkPair] = useState<Pair | null>(() => {
    const arbitrumParam = asAddress(params.get("arbitrum"));
    const ethereumParam = asAddress(params.get("ethereum"));
    return arbitrumParam || ethereumParam
      ? {
          arbitrum: arbitrumParam ?? address,
          ethereum: ethereumParam ?? address,
          method: validMethod(params.get("method")),
        }
      : null;
  });
  const [userPair, setUserPair] = useState<Pair | null>(linkPair);
  // The pair saved by an earlier wallet. It comes back on load only for one of its two addresses
  // (the wallet switch between step 1 and step 2). Any other wallet opens on its own pairing.
  const [draft, setDraft] = useState<Draft | null>(() =>
    linkPair ? null : loadDraft()
  );
  // The link's pair, until the pair is edited: from the URL, or from the session after the wallet
  // switch. While it's on screen, a notice asks the user to check it with whoever sent the link.
  const [linked, setLinked] = useState<Pair | null>(
    () => linkPair ?? (draft?.fromLink ? draft : null)
  );
  const draftHasWallet =
    !!draft &&
    [draft.arbitrum, draft.ethereum].some(
      (side) => isAddress(side) && isAddressEqual(side, address)
    );
  const [namedByShown, setNamedByShown] = useState(NAMED_BY_SHOWN);
  // The side being chosen, and what's typed for it. The pair changes only on Continue.
  const [choosing, setChoosing] = useState<Side | null>(null);
  const [typed, setTyped] = useState("");
  // "Change" on Voting wallet empties the Ethereum side to choose another. Until the pair changes
  // again, Cancel puts back the pair and the saved draft from before.
  const [beforeChange, setBeforeChange] = useState<{
    changed: Pair;
    userPair: Pair | null;
    draft: Draft | null;
  } | null>(null);
  // A link's pair moves into the session, and the link's query goes, so a later wallet switch
  // restores the pair as edited rather than as linked. Saved once per mount: the URL change re-runs
  // the effect below, and a pair already paired has cleared the draft by then.
  useEffect(() => {
    if (linkPair) saveDraft(linkPair, true);
  }, [linkPair, saveDraft]);
  useEffect(() => {
    // linkPair survives the navigation. Replacing an already clean URL would trigger it again.
    if (!linkPair || (!params.has("arbitrum") && !params.has("ethereum")))
      return;
    const rest = new URLSearchParams(params.toString());
    rest.delete("arbitrum");
    rest.delete("ethereum");
    if (linkPair.method) rest.delete("method");
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, {
      scroll: false,
    });
  }, [linkPair, params, pathname, router]);

  const settled =
    !ownEthereumSide.isPending &&
    !ownArbitrumSide.isPending &&
    !ownArbitrumCode.isPending;
  const defaultPair = useMemo((): Pair | null => {
    // A failed read is unknown, not "no claim": defaulting to {wallet, wallet} would show a paired
    // delegate a fresh "same" pair.
    if (
      !settled ||
      ownEthereumSide.data === undefined ||
      ownArbitrumSide.data === undefined
    )
      return null;
    const onEthereum = ownEthereumSide.data;
    const onArbitrum = ownArbitrumSide.data;
    if (onEthereum) return { arbitrum: onEthereum, ethereum: address };
    if (onArbitrum) return { arbitrum: address, ethereum: onArbitrum };
    // A contract on Arbitrum One that names nobody: the Ethereum side is still to choose.
    if (!ownArbitrumCode.isError && !signsWithOwnKey(ownArbitrumCode.data))
      return { arbitrum: address, ethereum: "" };
    // Otherwise it votes with its own voting power today, and the page opens on that: nothing
    // changes until the wallet picks another source. Addresses that named it are listed to pick.
    return { arbitrum: address, ethereum: address };
  }, [
    settled,
    ownEthereumSide.data,
    ownArbitrumSide.data,
    ownArbitrumCode.isError,
    ownArbitrumCode.data,
    address,
  ]);
  const restored = draftHasWallet ? draft : null;
  const chosenPair = userPair ?? restored ?? defaultPair;
  // The same address is the usual path for an EOA. A contract deployed on
  // just one chain needs a counterpart on the other chain, including when
  // the proposed pair came from a link. A failed code read is inconclusive.
  const bothWallet =
    !!chosenPair &&
    [chosenPair.arbitrum, chosenPair.ethereum].every(
      (side) => isAddress(side) && isAddressEqual(side, address)
    );
  const codeKnown = ownArbitrumCode.isSuccess && ownEthereumCode.isSuccess;
  const contractOnArbitrum = !signsWithOwnKey(ownArbitrumCode.data);
  const contractOnEthereum = !signsWithOwnKey(ownEthereumCode.data);
  const ethereumOnly = codeKnown && contractOnEthereum && !contractOnArbitrum;
  let pair = chosenPair;
  if (bothWallet) {
    if (
      ownArbitrumCode.data === undefined ||
      ownEthereumCode.data === undefined
    )
      pair = null;
    else if (ethereumOnly) pair = { arbitrum: "", ethereum: address };
    else if (codeKnown && contractOnArbitrum && !contractOnEthereum)
      pair = { arbitrum: address, ethereum: "" };
  }

  const edit = (next: Pair) => {
    // An authorization choice applies only to the two addresses it was made for.
    const updated = next.method
      ? { arbitrum: next.arbitrum, ethereum: next.ethereum }
      : next;
    setUserPair(updated);
    saveDraft(updated);
    setLinked(null);
  };
  // Keeps the pair on screen as it is, for the wallet switch an action usually leads to. Nothing
  // changed, so a link's pair stays the link's, notice included.
  const pin = (next: Pair) => {
    setUserPair(next);
    saveDraft(
      next,
      !!linked &&
        (["arbitrum", "ethereum"] as const).every(
          (side) => next[side].toLowerCase() === linked[side].toLowerCase()
        )
    );
  };
  const closeChoice = () => {
    setChoosing(null);
    setTyped("");
  };
  // Voting with its own voting power needs no other wallet, so there's no pair to carry across a
  // wallet switch.
  const resetPair = (next: Pair | null) => {
    clearDraft();
    setDraft(null);
    setLinked(null);
    setUserPair(next);
    closeChoice();
  };
  const choose = (side: Side, next?: Pair) => {
    if (next) edit(next);
    setChoosing(side);
    setTyped("");
  };

  const arbitrum = asAddress(pair?.arbitrum);
  const ethereum = asAddress(pair?.ethereum);
  const restorable =
    beforeChange && userPair === beforeChange.changed ? beforeChange : null;
  const {
    data: readPairing,
    error: claimError,
    refetch: refetchPairing,
    arbitrumClaim,
    arbitrumCode,
    sourceCode,
  } = useL1Pairing({
    l1,
    l2,
    deployment,
    arbitrum,
    ethereum,
  });

  // Check the proposed signer on each network, even before switching wallets.
  // A removal has no Ethereum signer. EIP-7702 accounts retain their own keys.
  const voter = ethereum === zeroAddress ? null : ethereum;
  const voterL2 = useArbitrumCode(l2, voter);
  const voterL1 = useEthereumCode(l1, voter);
  const roles =
    arbitrum && ethereum
      ? [
          {
            side: "arbitrum" as const,
            here: sourceCode.arbitrum,
            there: isAddressEqual(arbitrum, ethereum)
              ? voterL1
              : sourceCode.ethereum,
          },
          ...(voter
            ? [{ side: "ethereum" as const, here: voterL1, there: voterL2 }]
            : []),
        ]
      : [];
  const reads = roles.flatMap(({ here, there }) => [here, there]);
  const pairingError = claimError ?? reads.find((r) => r.error)?.error;
  const deploymentKnown = reads.every((r) => r.isSuccess);
  const pairing = reads.every((r) => r.data !== undefined)
    ? readPairing
    : undefined;
  const missing = (here: typeof voterL1, there: typeof voterL1) =>
    here.isSuccess &&
    there.isSuccess &&
    here.data === "0x" &&
    !signsWithOwnKey(there.data);
  const unavailableSide =
    roles.find(({ here, there }) => missing(here, there))?.side ?? null;
  async function checkVoterDeployment() {
    // Share in-flight reads with the final claim check.
    const available = await Promise.all(
      roles.map(async ({ here, there }) => {
        const [local, other] = await Promise.all([
          here.refetch({ cancelRefetch: false }),
          there.refetch({ cancelRefetch: false }),
        ]);
        return local.isSuccess && other.isSuccess && !missing(local, other);
      })
    );
    return available.every(Boolean);
  }

  const pairKey = `${arbitrum}-${ethereum}`;
  const plan = registrationPlan(
    unavailableSide ? undefined : pairing,
    address,
    pair?.method
  );
  // The other wallet can have a different default for the same pair.
  const method = !pairing
    ? pair?.method
    : plan.canChooseMethod
      ? plan.bySignature
        ? "signature"
        : "register"
      : undefined;
  // While editing, the old address is still in the draft. Zero means removal, not a wallet.
  const shareHref =
    !unavailableSide &&
    deploymentKnown &&
    !choosing &&
    arbitrum &&
    ethereum &&
    arbitrum !== zeroAddress &&
    ethereum !== zeroAddress
      ? registrationHref({ arbitrum, ethereum, method }, pathname)
      : null;
  const selectMethod = (method: PairingMethod) => {
    if (pair && plan.canChooseMethod) pin({ ...pair, method });
  };
  // A new destination or a different claim to overwrite needs fresh consent.
  const consentKey = `${pairKey}-${pairing?.arbitrumNames}-${plan.bySignature}`;
  const [confirmation, setConfirmation] = useState({
    consentKey,
    replace: false,
    handover: false,
  });
  if (confirmation.consentKey !== consentKey)
    setConfirmation({ consentKey, replace: false, handover: false });

  const arbitrumIsOwn = !!arbitrum && isAddressEqual(arbitrum, address);

  // Once the pair on screen is paired, the draft that carried the pair across wallets is done
  // with. The pair stays on screen; the next wallet opens on its own claims.
  const pairedNow = pairing?.status === "paired";
  useEffect(() => {
    if (pairedNow) clearDraft();
  }, [pairedNow, clearDraft]);
  // A pair the page worked out from this wallet's claims goes into the session too, while a step is
  // left: the next step is often the other side's, and switching to that wallet (with "Switch
  // wallet" or in the wallet itself) remounts the page, which then opens on this pair.
  const derivedLeft =
    !userPair &&
    !restored &&
    !!arbitrum &&
    !!ethereum &&
    !!pairing &&
    isAddressEqual(pairing.arbitrum, arbitrum) &&
    isAddressEqual(pairing.ethereum, ethereum) &&
    (pairing.status === "half" ||
      pairing.status === "signing" ||
      pairing.status === "broken");
  useEffect(() => {
    if (derivedLeft && arbitrum && ethereum)
      saveDraft({ arbitrum, ethereum, method });
  }, [derivedLeft, arbitrum, ethereum, method, saveDraft]);

  // What the wallet names on Ethereum: an EOA naming another address there doesn't vote from
  // itself, whatever it names on Arbitrum One.
  const ownEthereumNames = ownEthereumSide.data;
  const ownNamesOtherOnEthereum =
    !!ownEthereumNames && !isAddressEqual(ownEthereumNames, address);
  // The Ethereum address an EOA wallet names on Arbitrum One, when not itself: that address can
  // vote with the wallet's voting power too, until the wallet names itself instead.
  const ownArbitrumNames = ownArbitrumSide.data;
  const ownNamesOtherOnArbitrum =
    ownArbitrumNames && !isAddressEqual(ownArbitrumNames, address)
      ? ownArbitrumNames
      : null;

  const changeVoter = () => {
    const changed = {
      arbitrum: arbitrum ?? address,
      ethereum: "",
    };
    setBeforeChange({
      changed,
      userPair,
      draft: loadDraft(),
    });
    choose("ethereum", changed);
  };
  // The first failed read of the wallet's own claims and code, and whether an own claim has no
  // value at all (never read, not just out of date).
  const ownReadError =
    ownEthereumSide.error ??
    ownArbitrumSide.error ??
    ownEthereumCode.error ??
    ownArbitrumCode.error;
  const ownClaimUnread = [ownEthereumSide, ownArbitrumSide].some(
    (read) => read.isError && read.data === undefined
  );
  // One retry for every read that failed, the wallet's own and the pairing's.
  const retryFailedReads = () => {
    for (const read of [
      ownEthereumSide,
      ownArbitrumSide,
      ownEthereumCode,
      ownArbitrumCode,
      voterL1,
      voterL2,
    ])
      if (read.isError) void read.refetch();
    if (pairingError) void refetchPairing();
  };
  const cancelChoice = (side: Side) => {
    if (side === "ethereum" && restorable) {
      setUserPair(restorable.userPair);
      if (restorable.draft)
        saveDraft(restorable.draft, !!restorable.draft.fromLink);
      else clearDraft();
      setLinked(restorable.draft?.fromLink ? restorable.draft : null);
      setBeforeChange(null);
    }
    closeChoice();
  };
  return {
    arbitrumIsOwn,
    address,
    l1Id,
    l2Id,
    l1,
    l2,
    ownEthereumSide,
    ownArbitrumSide,
    ownArbitrumCode,
    ownEthereumCode,
    ethereumOnly,
    unavailableSide,
    mismatch:
      bothWallet && codeKnown && contractOnArbitrum !== contractOnEthereum,
    contractOnEthereum,
    session,
    readsFailed:
      !!(pairingError || ownReadError) || !codeKnown || !deploymentKnown,
    checkVoterDeployment,
    ownReadError,
    ownClaimUnread,
    retryFailedReads,
    linked,
    namedByShown,
    setNamedByShown,
    choosing,
    closeChoice,
    typed,
    setTyped,
    pair,
    edit,
    pin,
    selectOwn: () => resetPair({ arbitrum: address, ethereum: address }),
    choose,
    arbitrum,
    ethereum,
    shareHref,
    plan,
    selectMethod,
    pairKey,
    confirmation,
    setConfirmation,
    restorable,
    pairing,
    pairingError,
    refetchPairing,
    arbitrumClaim,
    arbitrumCode,
    ownEthereumNames,
    ownArbitrumNames,
    ownNamesOtherOnEthereum,
    ownNamesOtherOnArbitrum,
    dropLinkedPair: () => resetPair(null),
    userPair,
    changeVoter,
    cancelChoice,
  };
}
