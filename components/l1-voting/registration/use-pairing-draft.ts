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
/**
 * A pair kept in the session. `fromLink`: it came from a link and hasn't been edited since.
 * `derivedFor`: the page worked it out from this wallet's claims, and the user hasn't changed it.
 */
type Draft = Pair & { fromLink?: true; derivedFor?: Address };

const samePair = (a: Pair, b: Pair) =>
  (["arbitrum", "ethereum"] as const).every(
    (side) => a[side].toLowerCase() === b[side].toLowerCase()
  );
const hasWallet = (pair: Pair, wallet: Address) =>
  [pair.arbitrum, pair.ethereum].some(
    (side) => isAddress(side) && isAddressEqual(side, wallet)
  );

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
      // Each side is an address; anything else is an unfinished, stale or edited entry, and the
      // page falls back to the wallet's own pair.
      const side = (value: unknown): value is Address =>
        typeof value === "string" && isAddress(value);
      return parsed && side(parsed.arbitrum) && side(parsed.ethereum)
        ? {
            arbitrum: parsed.arbitrum,
            ethereum: parsed.ethereum,
            method: validMethod(parsed.method),
            ...(parsed.fromLink === true && { fromLink: true }),
            ...(side(parsed.derivedFor) && { derivedFor: parsed.derivedFor }),
          }
        : null;
    } catch {
      return null;
    }
  }
  /** The pair can be a restored draft, so where it came from is said on its own. */
  function saveDraft(
    { arbitrum, ethereum, method }: Pair,
    source?: Pick<Draft, "fromLink" | "derivedFor">
  ) {
    try {
      (storage ?? sessionStorage).setItem(
        STORAGE_KEYS.L1_PAIRING_DRAFT,
        JSON.stringify({ arbitrum, ethereum, method, ...source })
      );
    } catch {
      // Private mode or storage full: the pair just isn't remembered.
    }
  }
  /** Clears the saved pair, unless it's for two other wallets: it waits for one of them. */
  function clearDraft(wallet: Address, onScreen: Pair | null) {
    const saved = loadDraft();
    if (
      !saved ||
      !(hasWallet(saved, wallet) || (onScreen && samePair(saved, onScreen)))
    )
      return;
    try {
      (storage ?? sessionStorage).removeItem(STORAGE_KEYS.L1_PAIRING_DRAFT);
    } catch {
      // Nothing to clear.
    }
  }

  return { loadDraft, saveDraft, clearDraft };
}

export type Side = "arbitrum" | "ethereum";

/**
 * The pair a link names, or null when one of its addresses can't be read. `wallet` stands in only
 * for a side the link leaves out. The zero address has no voting power to use, so it's no source.
 */
function pairFromLink(params: URLSearchParams, wallet: Address): Pair | null {
  const side = (name: Side) =>
    params.has(name) ? asAddress(params.get(name)) : wallet;
  const arbitrum = side("arbitrum");
  const ethereum = side("ethereum");
  return arbitrum && arbitrum !== zeroAddress && ethereum
    ? { arbitrum, ethereum, method: validMethod(params.get("method")) }
    : null;
}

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
  const hasLink = params.has("arbitrum") || params.has("ethereum");
  const [linkPair] = useState<Pair | null>(() =>
    hasLink ? pairFromLink(params, address) : null
  );
  const [userPair, setUserPair] = useState<Draft | null>(linkPair);
  // The pair saved by an earlier wallet. It comes back on load only for one of its two addresses
  // (the wallet switch between step 1 and step 2). Any other wallet opens on its own pairing, and
  // so does the wallet a pair was worked out for, whose claims can be newer than that pair. A visit
  // with a link never uses it, also when the link can't be read.
  const [saved] = useState(() => (hasLink ? null : loadDraft()));
  const ownSaved =
    saved?.derivedFor && isAddressEqual(saved.derivedFor, address)
      ? saved
      : null;
  const [draft, setDraft] = useState(ownSaved ? null : saved);
  // The link's pair, until the pair is edited: from the URL, or from the session after the wallet
  // switch. While it's on screen, a notice asks the user to check it with whoever sent the link.
  const [linked, setLinked] = useState<Pair | null>(
    () => linkPair ?? (draft?.fromLink ? draft : null)
  );
  const [namedByShown, setNamedByShown] = useState(NAMED_BY_SHOWN);
  const linkUnreadable = hasLink && !userPair && !pairFromLink(params, address);
  // A visit that opened on such a link never showed the saved pair, so it leaves it as it is until
  // the user picks a pair, also once the link's query is gone.
  const [openedUnreadable] = useState(linkUnreadable);
  const keepSaved = openedUnreadable && !userPair;
  // The side being chosen, and what's typed for it. The pair changes only on Continue.
  const [choosing, setChoosing] = useState<Side | null>(null);
  const [typed, setTyped] = useState("");
  // "Change" on Voting wallet empties the Ethereum side to choose another. Until the pair changes
  // again, the saved pair stays as it was, and Cancel puts back the one on screen.
  const [beforeChange, setBeforeChange] = useState<{
    changed: Pair;
    userPair: Draft | null;
    linked: Pair | null;
  } | null>(null);
  // A link's pair moves into the session, and the link's query goes, so a later wallet switch
  // restores the pair as edited rather than as linked. Saved once per mount: the URL change re-runs
  // the effect below, and a pair already paired has cleared the draft by then.
  useEffect(() => {
    if (linkPair) saveDraft(linkPair, { fromLink: true });
  }, [linkPair, saveDraft]);
  useEffect(() => {
    // The query of a link that couldn't be read stays until the user has a pair without it.
    // Replacing an already clean URL would trigger the navigation again.
    if (!userPair || !hasLink) return;
    const rest = new URLSearchParams(params.toString());
    rest.delete("arbitrum");
    rest.delete("ethereum");
    if (validMethod(rest.get("method"))) rest.delete("method");
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, {
      scroll: false,
    });
  }, [userPair, hasLink, params, pathname, router]);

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
    // A wallet that once voted from itself still names itself on Ethereum. The address it names on
    // Arbitrum One is the pairing it has set up since.
    if (onEthereum && !(onArbitrum && isAddressEqual(onEthereum, address)))
      return { arbitrum: onEthereum, ethereum: address };
    if (onArbitrum) return { arbitrum: address, ethereum: onArbitrum };
    // A contract on Arbitrum One that names nobody: the Ethereum side is still to choose. A failed
    // refetch of its code keeps the value read before.
    if (!signsWithOwnKey(ownArbitrumCode.data))
      return { arbitrum: address, ethereum: "" };
    // Otherwise it votes with its own voting power today, and the page opens on that: nothing
    // changes until the wallet picks another source. Addresses that named it are listed to pick.
    return { arbitrum: address, ethereum: address };
  }, [
    settled,
    ownEthereumSide.data,
    ownArbitrumSide.data,
    ownArbitrumCode.data,
    address,
  ]);
  const restored = draft && hasWallet(draft, address) ? draft : null;
  // The user's choice to register stays while this wallet's claims still give the pair it was made
  // for. A saved "signature" can be the page's own default, so it isn't taken for a choice.
  const ownPair =
    defaultPair &&
    ownSaved?.method === "register" &&
    samePair(ownSaved, defaultPair)
      ? { ...defaultPair, method: ownSaved.method }
      : defaultPair;
  const chosenPair = userPair ?? restored ?? ownPair;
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

  const edit = ({ arbitrum, ethereum }: Pair) => {
    // An authorization choice applies only to the two addresses it was made for.
    const next = { arbitrum, ethereum };
    setUserPair(next);
    saveDraft(next);
    setLinked(null);
  };
  // Keeps the pair on screen as it is, for the wallet switch an action usually leads to. Nothing
  // changed, so a link's pair stays the link's, notice included.
  const pin = (next: Pair, derivedFor?: Address) => {
    setUserPair({ ...next, derivedFor });
    saveDraft(next, {
      ...(linked && samePair(next, linked) && { fromLink: true }),
      derivedFor,
    });
  };
  const closeChoice = () => {
    setChoosing(null);
    setTyped("");
  };
  // Voting with its own voting power needs no other wallet, so there's no pair to carry across a
  // wallet switch.
  const resetPair = (next: Pair | null) => {
    clearDraft(address, pair);
    setDraft(null);
    setLinked(null);
    setUserPair(next);
    closeChoice();
  };
  const selectOwn = () => {
    const own = { arbitrum: address, ethereum: address };
    resetPair(own);
    // A contract on both chains claims on each, from a session on that chain.
    if (contractOnArbitrum && contractOnEthereum) saveDraft(own);
  };
  const choose = (side: Side) => {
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
    if (!pair || !plan.canChooseMethod) return;
    // The choice doesn't change where the pair came from.
    const from = userPair ?? restored;
    pin({ ...pair, method }, from ? from.derivedFor : address);
  };
  // An action keeps the pair through the wallet switch that usually follows.
  const pinCurrent = () => {
    if (pair && arbitrum && ethereum && !userPair)
      pin(pair, restored ? restored.derivedFor : address);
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

  // Once the pair on screen has nothing left to do, the draft that carried it across wallets is
  // done with. The pair stays on screen; the next wallet opens on its own claims.
  const finished =
    plan.removed || pairing?.status === "paired" || pairing?.status === "same";
  useEffect(() => {
    if (finished && !keepSaved && arbitrum && ethereum)
      clearDraft(address, { arbitrum, ethereum });
  }, [finished, keepSaved, arbitrum, ethereum, address, clearDraft]);
  // A pair the page worked out from this wallet's claims goes into the session too, while a step is
  // left: the next step is often the other side's, and switching to that wallet (with "Switch
  // wallet" or in the wallet itself) remounts the page, which then opens on this pair. A pair the
  // user or a link put there for two other wallets stays.
  const derivedLeft =
    !userPair && !restored && !keepSaved && !!pairing && !finished;
  // The other wallet names another address, so it opens on that pairing and not on this pair, unless
  // the user hands this one over. A personal wallet that names itself on Ethereum may just have voted
  // from itself before. A contract that does so uses its own voting power.
  const otherNames = arbitrumIsOwn
    ? pairing?.ethereumNames
    : pairing?.arbitrumNames;
  const votedFromItself =
    arbitrumIsOwn &&
    !!otherNames &&
    !!ethereum &&
    isAddressEqual(otherNames, ethereum) &&
    signsWithOwnKey(voterL2.data);
  const otherHasPairing =
    !!otherNames && !isAddressEqual(otherNames, address) && !votedFromItself;
  useEffect(() => {
    if (!derivedLeft || !arbitrum || !ethereum) return;
    const saved = loadDraft();
    if (saved && !saved.derivedFor) return;
    if (otherHasPairing) clearDraft(address, null);
    else saveDraft({ arbitrum, ethereum, method }, { derivedFor: address });
  }, [
    derivedLeft,
    otherHasPairing,
    arbitrum,
    ethereum,
    method,
    address,
    loadDraft,
    saveDraft,
    clearDraft,
  ]);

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
    setBeforeChange({ changed, userPair, linked });
    setUserPair(changed);
    setLinked(null);
    choose("ethereum");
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
      setLinked(restorable.linked);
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
    linkUnreadable,
    namedByShown,
    setNamedByShown,
    choosing,
    closeChoice,
    typed,
    setTyped,
    pair,
    edit,
    pinCurrent,
    selectOwn,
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
    changeVoter,
    cancelChoice,
  };
}
