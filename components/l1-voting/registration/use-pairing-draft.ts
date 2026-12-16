import { useQuery } from "@tanstack/react-query";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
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
  useL1Pairing,
} from "@/hooks/use-l1-pairing";
import { registrationHref, signsWithOwnKey } from "@/lib/l1-voting/pairing";
import { type PinnedDeployment } from "@/lib/l1-voting/trust";

type Pair = { arbitrum: string; ethereum: string };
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
function loadDraft(): Draft | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT);
    const parsed = raw ? (JSON.parse(raw) as Partial<Draft>) : null;
    // Each side is empty (still to fill in) or an address; anything else is a stale or edited
    // entry, and the page falls back to the wallet's own pair.
    const side = (value: unknown) =>
      typeof value === "string" && (value === "" || isAddress(value));
    return parsed && side(parsed.arbitrum) && side(parsed.ethereum)
      ? {
          arbitrum: parsed.arbitrum!,
          ethereum: parsed.ethereum!,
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
    ...(fromLink && { fromLink: true }),
  };
  try {
    sessionStorage.setItem(
      STORAGE_KEYS.L1_PAIRING_DRAFT,
      JSON.stringify(draft)
    );
  } catch {
    // Private mode or storage full: the pair just isn't remembered.
  }
}
function clearDraft() {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.L1_PAIRING_DRAFT);
  } catch {
    // Nothing to clear.
  }
}

export type Side = "arbitrum" | "ethereum";

/** Read the wallet's own claims and keep the chosen pair across the switch to the second wallet. */
export function usePairingDraft(deployment: PinnedDeployment) {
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
  const ownEthereumCode = useQuery({
    queryKey: ["l1-voting", "ethereum-code", l1?.uid, address],
    queryFn: async () => (await l1!.getCode({ address })) ?? "0x",
    enabled: !!l1,
    staleTime: 10_000,
  });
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
  }, [linkPair]);
  useEffect(() => {
    if (!linkPair) return;
    const rest = new URLSearchParams(params.toString());
    rest.delete("arbitrum");
    rest.delete("ethereum");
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
    if (!settled || ownEthereumSide.isError || ownArbitrumSide.isError)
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
    ownEthereumSide.isError,
    ownArbitrumSide.isError,
    ownEthereumSide.data,
    ownArbitrumSide.data,
    ownArbitrumCode.isError,
    ownArbitrumCode.data,
    address,
  ]);
  const restored = draftHasWallet ? draft : null;
  const chosenPair = userPair ?? restored ?? defaultPair;
  // For a wallet with its own key, the wallet on both sides means "votes with its own voting
  // power". A contract on Arbitrum One pairs with itself only where its address has code on
  // Ethereum too, by naming itself on both chains. With no code there, its Ethereum side is still
  // to choose. A failed read is unknown, and the pair stays as chosen.
  const bothWallet =
    !!chosenPair &&
    [chosenPair.arbitrum, chosenPair.ethereum].every(
      (side) => isAddress(side) && isAddressEqual(side, address)
    );
  const contractOnArbitrum =
    !ownArbitrumCode.isError && !signsWithOwnKey(ownArbitrumCode.data);
  const pair: Pair | null = !bothWallet
    ? chosenPair
    : ownArbitrumCode.isPending ||
        (contractOnArbitrum && ownEthereumCode.isPending)
      ? null
      : contractOnArbitrum &&
          ownEthereumCode.isSuccess &&
          signsWithOwnKey(ownEthereumCode.data)
        ? { arbitrum: address, ethereum: "" }
        : chosenPair;

  const edit = (next: Pair) => {
    setUserPair(next);
    saveDraft(next);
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
  // Voting with its own voting power needs no other wallet, so there's no pair to carry across a
  // wallet switch.
  const selectOwn = () => {
    clearDraft();
    setDraft(null);
    setLinked(null);
    setUserPair({ arbitrum: address, ethereum: address });
    setChoosing(null);
    setTyped("");
  };
  const choose = (side: Side, next?: Pair) => {
    if (next) edit(next);
    setChoosing(side);
    setTyped("");
  };

  const arbitrum = asAddress(pair?.arbitrum);
  const ethereum = asAddress(pair?.ethereum);
  // While editing, the old address is still in the draft. Zero means removal, not a wallet.
  const shareHref =
    !choosing &&
    arbitrum &&
    ethereum &&
    arbitrum !== zeroAddress &&
    ethereum !== zeroAddress
      ? registrationHref({ arbitrum, ethereum }, pathname)
      : null;
  const restorable =
    beforeChange && userPair === beforeChange.changed ? beforeChange : null;
  const {
    data: pairing,
    error: pairingError,
    refetch: refetchPairing,
    arbitrumClaim,
    arbitrumCode,
  } = useL1Pairing({
    l1,
    l2,
    deployment,
    arbitrum,
    ethereum,
  });

  const pairKey = `${arbitrum}-${ethereum}`;
  // A new destination or a different claim to overwrite needs fresh consent.
  const consentKey = `${pairKey}-${pairing?.arbitrumNames}`;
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
  }, [pairedNow]);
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
    if (derivedLeft && arbitrum && ethereum) saveDraft({ arbitrum, ethereum });
  }, [derivedLeft, arbitrum, ethereum]);

  // What the wallet names on Ethereum: an EOA naming another address there doesn't vote from
  // itself, whatever it names on Arbitrum One.
  const ownEthereumNames = ownEthereumSide.data;
  const ownNamesOtherOnEthereum =
    !!ownEthereumNames && !isAddressEqual(ownEthereumNames, address);
  // The Ethereum address an EOA wallet names on Arbitrum One, when not itself: that address can
  // vote with the wallet's voting power too, until the wallet names itself instead.
  const ownArbitrumNames = ownArbitrumSide.data;
  const ownNamesOtherOnArbitrum =
    ownArbitrumNames &&
    !isAddressEqual(ownArbitrumNames, address) &&
    signsWithOwnKey(ownArbitrumCode.data)
      ? ownArbitrumNames
      : null;

  const dropLinkedPair = () => {
    clearDraft();
    setDraft(null);
    setLinked(null);
    setUserPair(null);
    setChoosing(null);
    setTyped("");
  };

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
  const cancelChoice = (side: Side) => {
    if (side === "ethereum" && restorable) {
      setUserPair(restorable.userPair);
      if (restorable.draft)
        saveDraft(restorable.draft, !!restorable.draft.fromLink);
      else clearDraft();
      setLinked(restorable.draft?.fromLink ? restorable.draft : null);
      setBeforeChange(null);
    }
    setChoosing(null);
    setTyped("");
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
    linked,
    namedByShown,
    setNamedByShown,
    choosing,
    setChoosing,
    typed,
    setTyped,
    pair,
    edit,
    pin,
    selectOwn,
    choose,
    arbitrum,
    ethereum,
    shareHref,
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
    ownNamesOtherOnEthereum,
    ownNamesOtherOnArbitrum,
    dropLinkedPair,
    userPair,
    changeVoter,
    cancelChoice,
  };
}
