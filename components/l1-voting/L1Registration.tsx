"use client";

import { useAppKit } from "@reown/appkit/react";
import {
  keepPreviousData,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Clock,
  Info,
  Wallet,
} from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";
import {
  type Address,
  getAddress,
  type Hex,
  isAddress,
  isAddressEqual,
  isHash,
  parseAbi,
  zeroAddress,
} from "viem";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";

import { AddressFormatToggle } from "@/components/l1-voting/AddressFormatToggle";
import { ChainLogo } from "@/components/l1-voting/ChainLogo";
import {
  addressExplorerHref,
  AddressName,
} from "@/components/l1-voting/registration/AddressName";
import { SafeHandoff } from "@/components/l1-voting/registration/SafeHandoff";
import {
  HowEthereumReads,
  WhyStepTwoIsOptional,
} from "@/components/l1-voting/registration/StepInfo";
import { TxButton, useTxActions } from "@/components/l1-voting/registration/tx";
import {
  type EthereumToday,
  movableVotes,
} from "@/components/l1-voting/registration/voting-power";
import {
  Choice,
  ChoiceList,
  ChoiceRow,
  type Part,
  PowerBar,
  type RowState,
  Tag,
  Tile,
  ToDoRow,
} from "@/components/l1-voting/registration/VotingChoice";
import { TxLink } from "@/components/l1-voting/TxLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { ARBITRUM_CHAIN_ID } from "@/config/arbitrum-governance";
import {
  isLocalChainsEnabled,
  l1VotingChainId,
  l2ChainId,
} from "@/config/chains";
import { STORAGE_KEYS } from "@/config/storage-keys";
import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import { useL1Pairing } from "@/hooks/use-l1-pairing";
import { useL1VotingDeployment } from "@/hooks/use-l1-voting-trust";
import { useSiwe } from "@/hooks/use-siwe";
import { formatVotingPower, shortenAddress } from "@/lib/format-utils";
import { l1VotingApi } from "@/lib/l1-voting/api";
import { signsWithOwnKey } from "@/lib/l1-voting/later-vote";
import type { PairingStatus } from "@/lib/l1-voting/pairing";
import { SAFE_ABI, SAFE_WALLET, safeAppHref } from "@/lib/l1-voting/safe";
import {
  safeTxServiceClient,
  safeTxServiceUrl,
} from "@/lib/l1-voting/safe-tx-service";
import { waitForSentTx } from "@/lib/l1-voting/sent-tx";
import {
  ARBITRUM_CONFIRMATION_DAYS,
  ARBITRUM_CONFIRMATION_WORST_DAYS,
  PAIRING_WINDOW_DAYS,
} from "@/lib/l1-voting/timing";
import {
  DEPLOYMENT_CHECK_FAILED,
  DeploymentCheckError,
  type PinnedDeployment,
} from "@/lib/l1-voting/trust";

const GET_VOTES_ABI = parseAbi([
  "function getVotes(address account) view returns (uint256)",
]);
/** What the step 2 options need of the ARB token on Arbitrum One (ERC20Votes). */
const TOKEN_DELEGATION_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function delegates(address account) view returns (address)",
  "function delegate(address delegatee)",
]);

type Pair = { arbitrum: string; ethereum: string };
/** A pair kept in the session. `fromLink`: it came from a link and hasn't been edited since. */
type Draft = Pair & { fromLink?: true };

/** Safes checked for ownership at once (two Arbitrum One reads each). */
const SAFE_CHECK_BATCH = 5;
/** Safes listed before "Show more". */
const SAFES_SHOWN = 10;
/**
 * Addresses that named this wallet listed before "Show more", most voting power first. Anyone can
 * name any address, so the list stays short.
 */
const NAMED_BY_SHOWN = 3;
/** The tag on a source that named this wallet as its Ethereum address. */
const NAMED_THIS_WALLET = "Named this wallet";

/** The tag on a Safe this wallet signs for, given how many signers it has. */
function signersText(signers: number): string {
  return signers === 1
    ? "You are its only signer"
    : `You are 1 of ${signers} signers`;
}

const asAddress = (value: string | null | undefined): Address | null =>
  value && isAddress(value) ? getAddress(value) : null;
const nonZero = (value: Address | undefined | null): Address | null =>
  value && value !== zeroAddress ? getAddress(value) : null;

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

/**
 * Pair one delegate's two addresses for L1 voting: the Arbitrum One address holding the votes
 * (often a Safe) names the Ethereum address that casts them, and that Ethereum address names it
 * back. Each side is sent from its own wallet (a Safe's side from its queue in Safe{Wallet}, where
 * its signers sign it), so the page shows the whole pairing and says which wallet to connect for
 * what's left.
 */
export function L1Registration() {
  const { address, isConnected } = useAccount();
  const { open } = useAppKit();
  const { data: deployment, isPending, error } = useL1VotingDeployment();

  if (!isPending && !deployment)
    return (
      <Card variant="glass">
        <CardContent className="pt-6">
          <p
            className="text-sm text-muted-foreground"
            data-testid="l1-registration-unavailable"
          >
            {error instanceof DeploymentCheckError
              ? DEPLOYMENT_CHECK_FAILED
              : "L1 voting is not available yet."}
          </p>
        </CardContent>
      </Card>
    );

  if (!isConnected)
    return (
      <Card variant="glass">
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Wallet className="h-4 w-4 text-muted-foreground" />
            Wallet
          </CardTitle>
          <CardDescription>
            Connect either of the two wallets: the Arbitrum One address that
            holds your voting power (for a Safe, the Safe itself through{" "}
            {SAFE_WALLET}), or the address you vote from on Ethereum.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button className="w-full sm:w-auto" onClick={() => open()}>
            <Wallet className="mr-2 h-4 w-4" />
            Connect Wallet
          </Button>
        </CardContent>
      </Card>
    );

  if (!deployment) return <L1RegistrationSkeleton />;
  // Remounts per wallet: the pair being set up comes back from the session.
  return <PairingFlow key={address} deployment={deployment} />;
}

export function L1RegistrationSkeleton() {
  return (
    <div className="space-y-4">
      <div className="glass-subtle backdrop-blur h-72 animate-pulse rounded-2xl" />
      <div className="glass-subtle backdrop-blur h-40 animate-pulse rounded-2xl" />
    </div>
  );
}

function PairingFlow({ deployment }: { deployment: PinnedDeployment }) {
  const { address: connected } = useAccount();
  const address = connected!;
  const { open } = useAppKit();
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const l1Id = l1VotingChainId();
  const l2Id = l2ChainId();
  const l1 = usePublicClient({ chainId: l1Id });
  const l2 = usePublicClient({ chainId: l2Id });
  const ensureL1 = useEnsureChain(l1Id);
  const ensureL2 = useEnsureChain(l2Id);
  const { writeContractAsync } = useWriteContract();
  // Signed in acting as a Safe: that Safe is the Arbitrum One address this owner is here for.
  // The session also lists the Safes the signer is known to own.
  const { actingAs, session } = useSiwe();

  // The connected wallet's own claims and the indexer's suggestions, for the default pair.
  const ownEthereumSide = useQuery({
    queryKey: ["l1-voting", "l1-claim", address],
    queryFn: () =>
      l1!.readContract({
        address: deployment.l1DelegateMapping,
        abi: DelegateMappingAbi,
        functionName: "claimed",
        args: [address],
      }) as Promise<Address>,
    enabled: !!l1,
  });
  const ownArbitrumSide = useQuery({
    queryKey: ["l1-voting", "l2-claim", address],
    queryFn: () =>
      l2!.readContract({
        address: deployment.l2DelegateMapping,
        abi: DelegateMappingAbi,
        functionName: "claimed",
        args: [address],
      }) as Promise<Address>,
    enabled: !!l2,
  });
  // A contract on Arbitrum One (a Safe) lives on that chain only: the same address on Ethereum
  // isn't its owners', so it never defaults to itself as the Ethereum side.
  const ownArbitrumCode = useQuery({
    queryKey: ["l1-voting", "l2-code", address],
    queryFn: () => l2!.getCode({ address }),
    enabled: !!l2,
    staleTime: Infinity,
  });
  const registrations = useQuery({
    queryKey: ["l1-voting", "registrations"],
    queryFn: () => l1VotingApi.registrations(),
    staleTime: 60_000,
    retry: false,
  });
  // Arbitrum One addresses that named this wallet as their Ethereum address. Only suggestions:
  // picking one reads both sides from the chains.
  const namedBy = useMemo(() => {
    const out: Address[] = [];
    for (const r of registrations.data ?? []) {
      const from = asAddress(r.l2Delegate);
      const to = asAddress(r.l1Address);
      if (!from || !to || !isAddressEqual(to, address)) continue;
      if (isAddressEqual(from, address)) continue;
      if (!out.some((a) => isAddressEqual(a, from))) out.push(from);
    }
    return out;
  }, [registrations.data, address]);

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
  // (the wallet switch between step 1 and step 2). An owner of its Arbitrum One Safe gets it back
  // by picking that Safe under "Whose votes?". Any other wallet opens on its own pairing.
  const [draft, setDraft] = useState<Draft | null>(() =>
    linkPair ? null : loadDraft()
  );
  // The link's pair, until the pair is edited: from the URL, or from the session after the wallet
  // switch. While it's on screen, a notice asks the user to check it with whoever sent the link.
  const [linked, setLinked] = useState<Pair | null>(
    () => linkPair ?? (draft?.fromLink ? draft : null)
  );
  const draftArbitrum = asAddress(draft?.arbitrum);
  const draftHasWallet =
    !!draft &&
    [draft.arbitrum, draft.ethereum].some(
      (side) => isAddress(side) && isAddressEqual(side, address)
    );
  // Safes this wallet may own, from: the Safe Transaction Service's list for this owner, asked only
  // after "Find my Safes" (it sends the service this wallet's address); the session's Safes, the one acted as, and the saved pair's; and, where there's no hosted service
  // to ask (the local chains), every Arbitrum One address that has paired. Each is offered under
  // "Whose Arbitrum One voting power?" only once Arbitrum One confirms this wallet is an owner.
  const safeService = useMemo(() => {
    const url = safeTxServiceUrl(l2Id);
    return url ? safeTxServiceClient(url) : null;
  }, [l2Id]);
  // In memory only. The flow remounts for each wallet, so another wallet starts unasked.
  const [findSafesAsked, setFindSafesAsked] = useState(false);
  const serviceSafes = useQuery({
    queryKey: ["l1-voting", "service-safes", l2Id, address],
    queryFn: () => safeService!.safesOf(address),
    enabled: !!safeService && findSafesAsked,
    staleTime: 60_000,
    retry: false,
  });
  // A list cached from an earlier click on this wallet counts only after a new one.
  const serviceSafesList = findSafesAsked ? serviceSafes.data : undefined;
  const pairedAddresses = useMemo(
    () =>
      isLocalChainsEnabled() || !safeService
        ? (registrations.data ?? []).map((r) => r.l2Delegate)
        : [],
    [registrations.data, safeService]
  );
  const safeCandidates = useMemo(() => {
    const out: Address[] = [];
    for (const value of [
      ...(serviceSafesList ?? []),
      ...(session?.safes ?? []),
      actingAs,
      draft?.arbitrum,
      ...pairedAddresses,
    ]) {
      const safe = asAddress(value);
      if (!safe || isAddressEqual(safe, address)) continue;
      if (!out.some((a) => isAddressEqual(a, safe))) out.push(safe);
    }
    return out;
  }, [
    serviceSafesList,
    session?.safes,
    actingAs,
    draft?.arbitrum,
    pairedAddresses,
    address,
  ]);
  const ownedSafes = useQuery({
    queryKey: ["l1-voting", "owned-safes", address, safeCandidates],
    queryFn: async () => {
      // How many signers the Safe has, if this wallet is one of them.
      const signersIfOwned = async (safe: Address) => {
        try {
          if (signsWithOwnKey(await l2!.getCode({ address: safe })))
            return null;
          const value = await l2!.readContract({
            address: safe,
            abi: SAFE_ABI,
            functionName: "getOwners",
          });
          return Array.isArray(value) &&
            value.some((o) => isAddress(o) && isAddressEqual(o, address))
            ? value.length
            : null;
        } catch {
          // A Safe that can't be read isn't offered.
          return null;
        }
      };
      // A few at a time: the service's list for an owner has no cap.
      const owned: { safe: Address; signers: number }[] = [];
      for (let i = 0; i < safeCandidates.length; i += SAFE_CHECK_BATCH) {
        const batch = safeCandidates.slice(i, i + SAFE_CHECK_BATCH);
        const results = await Promise.all(batch.map(signersIfOwned));
        batch.forEach((safe, j) => {
          const signers = results[j];
          if (signers) owned.push({ safe, signers });
        });
      }
      return owned;
    },
    enabled: !!l2 && safeCandidates.length > 0,
    retry: false,
    // A new candidate list keeps the Safes already confirmed listed while it's checked.
    placeholderData: keepPreviousData,
  });
  const safes = useMemo(
    () => (ownedSafes.data ?? []).map((o) => o.safe),
    [ownedSafes.data]
  );
  const signersOf = (safe: Address) =>
    ownedSafes.data?.find((o) => isAddressEqual(o.safe, safe))?.signers;
  const [safesShown, setSafesShown] = useState(SAFES_SHOWN);
  const [namedByShown, setNamedByShown] = useState(NAMED_BY_SHOWN);
  // "Also delegate the ARB you hold": ticked for this Arbitrum One address, so picking another
  // source unticks it.
  const [combineFor, setCombineFor] = useState<Address | null>(null);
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
  // The Arbitrum One address last entered under "Another Arbitrum One address…".
  const [typedArbitrum, setTypedArbitrum] = useState<Address | null>(null);
  // Step 1 replacing the Arbitrum address's current claim waits for a confirm, per pair.
  const [replaceConfirmedFor, setReplaceConfirmedFor] = useState<string | null>(
    null
  );
  // Step 1 for another Ethereum address waits for a tick that it's the user's, per pair.
  const [handoverCheckedFor, setHandoverCheckedFor] = useState<string | null>(
    null
  );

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
    !ownArbitrumCode.isPending &&
    !registrations.isPending;
  const defaultPair = useMemo((): Pair | null => {
    // A failed read is unknown, not "no claim": defaulting to {wallet, wallet} would show a paired
    // delegate a fresh "same" pair.
    if (!settled || ownEthereumSide.isError || ownArbitrumSide.isError)
      return null;
    const onEthereum = nonZero(ownEthereumSide.data);
    const onArbitrum = nonZero(ownArbitrumSide.data);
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
  // "Whose votes?": the Arbitrum One address picked there (the wallet itself or a Safe it owns),
  // undefined until a pick. Before one, a Safe acted as is preselected.
  const [picked, setPicked] = useState<Address | undefined>(undefined);
  const actingSafe = asAddress(actingAs);
  const forSafe =
    picked !== undefined
      ? isAddressEqual(picked, address)
        ? null
        : picked
      : actingSafe && !isAddressEqual(actingSafe, address)
        ? actingSafe
        : null;
  const l2ClaimQuery = (who: Address | null) => ({
    queryKey: ["l1-voting", "l2-claim", who],
    queryFn: () =>
      l2!.readContract({
        address: deployment.l2DelegateMapping,
        abi: DelegateMappingAbi,
        functionName: "claimed",
        args: [who!],
      }) as Promise<Address>,
  });
  const safeClaim = useQuery({
    ...l2ClaimQuery(forSafe),
    enabled: !!l2 && !!forSafe,
  });
  // A Safe opens on the Ethereum address it names today, so the page shows where it stands; else
  // on the side saved for it; else the Ethereum side is still to choose.
  const safePair = useMemo((): Pair | null => {
    if (!forSafe || safeClaim.isPending) return null;
    const named = safeClaim.isSuccess ? nonZero(safeClaim.data) : null;
    if (named) return { arbitrum: forSafe, ethereum: named };
    if (
      draft &&
      draftArbitrum &&
      isAddressEqual(draftArbitrum, forSafe) &&
      isAddress(draft.ethereum)
    )
      return { arbitrum: forSafe, ethereum: draft.ethereum };
    return { arbitrum: forSafe, ethereum: "" };
  }, [
    forSafe,
    safeClaim.isPending,
    safeClaim.isSuccess,
    safeClaim.data,
    draft,
    draftArbitrum,
  ]);
  const restored = draftHasWallet && picked === undefined ? draft : null;
  const chosenPair =
    userPair ??
    (picked !== undefined
      ? forSafe
        ? safePair
        : defaultPair
      : (restored ?? (forSafe ? safePair : defaultPair)));
  // The wallet on both sides means "votes with its own voting power", which needs its own key on
  // Ethereum. A contract wallet (a Safe) has none there, so its Ethereum side is still to choose.
  const bothWallet =
    !!chosenPair &&
    [chosenPair.arbitrum, chosenPair.ethereum].every(
      (side) => isAddress(side) && isAddressEqual(side, address)
    );
  const pair: Pair | null = !bothWallet
    ? chosenPair
    : ownArbitrumCode.isPending
      ? null
      : !ownArbitrumCode.isError && !signsWithOwnKey(ownArbitrumCode.data)
        ? { arbitrum: address, ethereum: "" }
        : chosenPair;

  const edit = (next: Pair) => {
    setUserPair(next);
    saveDraft(next);
    setLinked(null);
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
  // A Safe's claim is read before switching to it, so the card changes in one step instead of
  // dropping to the loading skeleton.
  const [picking, setPicking] = useState(false);
  const pick = async (option: Address) => {
    if (!isAddressEqual(option, address) && l2) {
      setPicking(true);
      await queryClient.fetchQuery(l2ClaimQuery(option)).catch(() => undefined);
      setPicking(false);
    }
    setUserPair(null);
    setLinked(null);
    setPicked(option);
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
  const restorable =
    beforeChange && userPair === beforeChange.changed ? beforeChange : null;
  const {
    data: pairing,
    error: pairingError,
    refetch: refetchPairing,
  } = useL1Pairing({
    l1,
    l2,
    deployment,
    arbitrum,
    ethereum,
  });

  // What the Arbitrum One side names today, read on its own: with no Ethereum side chosen yet
  // there's no pairing to read it from.
  // The wallet's own claim is already read above, under the same query key: a second observer would
  // refetch it, and a failed refetch would read as "couldn't read this wallet's pairing".
  const arbitrumIsOwn = !!arbitrum && isAddressEqual(arbitrum, address);
  const otherArbitrumClaim = useQuery({
    ...l2ClaimQuery(arbitrum),
    enabled: !!l2 && !!arbitrum && !arbitrumIsOwn,
  });
  const arbitrumClaim = arbitrumIsOwn ? ownArbitrumSide : otherArbitrumClaim;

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

  // Display only: when the Arbitrum One side becomes visible on Ethereum, whether it was removed,
  // and the transactions behind done steps. Everything the page acts on comes from the chains.
  const { data: indexed, refetch: refetchIndexed } = useQuery({
    queryKey: ["l1-voting", "registration", arbitrum],
    queryFn: () => l1VotingApi.registration(arbitrum!),
    enabled: !!arbitrum,
    refetchInterval: 10_000,
    retry: false,
  });

  // The Arbitrum One side's owners if it's a Safe (none for an EOA): an owner acts for it.
  const {
    data: owners,
    isLoading: ownersLoading,
    error: ownersError,
    refetch: refetchOwners,
  } = useQuery({
    queryKey: ["l1-voting", "safe-owners", arbitrum],
    queryFn: async () => {
      if (signsWithOwnKey(await l2!.getCode({ address: arbitrum! }))) return [];
      const value = await l2!.readContract({
        address: arbitrum!,
        abi: SAFE_ABI,
        functionName: "getOwners",
      });
      return Array.isArray(value) ? (value as Address[]) : [];
    },
    enabled: !!l2 && !!arbitrum,
    retry: false,
  });
  // Whether this wallet's signature alone executes for the Safe on screen. Read only for the one
  // picked, and only when this wallet is one of several owners: a sole owner's threshold is 1.
  const arbitrumThreshold = useQuery({
    queryKey: ["l1-voting", "safe-threshold", arbitrum],
    queryFn: async () =>
      Number(
        await l2!.readContract({
          address: arbitrum!,
          abi: SAFE_ABI,
          functionName: "getThreshold",
        })
      ),
    enabled:
      !!l2 &&
      !!arbitrum &&
      !!owners &&
      owners.length > 1 &&
      owners.some((o) => isAddress(o) && isAddressEqual(o, address)),
    retry: false,
  });

  // The ARB token on Arbitrum One, from the pin (checked against Ethereum when the page loaded).
  const token = deployment.l2Token;
  const { data: votingPower } = useQuery({
    queryKey: ["l1-voting", "votes-now", token, arbitrum],
    queryFn: () =>
      l2!.readContract({
        address: token,
        abi: GET_VOTES_ABI,
        functionName: "getVotes",
        args: [arbitrum!],
      }),
    enabled: !!l2 && !!arbitrum,
  });
  // The wallet's own voting power, and each owned Safe's, for "Whose votes?" and the step 2 note.
  const { data: ownVotes } = useQuery({
    queryKey: ["l1-voting", "votes-now", token, address],
    queryFn: () =>
      l2!.readContract({
        address: token,
        abi: GET_VOTES_ABI,
        functionName: "getVotes",
        args: [address],
      }),
    enabled: !!l2,
  });
  // The wallet's ARB and who it delegates it to: the part of its voting power it can move.
  const { data: ownDelegation } = useQuery({
    queryKey: ["l1-voting", "own-delegation", token, address],
    queryFn: async () => {
      const arb = { address: token, abi: TOKEN_DELEGATION_ABI } as const;
      const [balance, delegatesTo] = await Promise.all([
        l2!.readContract({
          ...arb,
          functionName: "balanceOf",
          args: [address],
        }),
        l2!.readContract({
          ...arb,
          functionName: "delegates",
          args: [address],
        }),
      ]);
      return { balance, delegatesTo };
    },
    enabled: !!l2 && ownVotes !== undefined,
  });
  // What the pair's Ethereum side votes with on Ethereum today, before this pair: the Arbitrum One
  // address it names there, or itself when it names none (the vote panel falls back to the voter).
  // Another address counts only once it names the Ethereum side back on Arbitrum One, or signs for
  // it on each proposal.
  const namesToday =
    pairing && ethereum && ethereum !== zeroAddress
      ? (pairing.ethereumNames ?? ethereum)
      : null;
  const namesOther =
    !!namesToday && !!ethereum && !isAddressEqual(namesToday, ethereum);
  // The pair on screen already reads that pairing when it's the pair's own Arbitrum One side.
  const namesPairSide =
    namesOther && !!arbitrum && isAddressEqual(namesToday!, arbitrum);
  const {
    data: todayPairing,
    error: todayPairingError,
    refetch: refetchTodayPairing,
  } = useL1Pairing({
    l1,
    l2,
    deployment,
    arbitrum: namesOther && !namesPairSide ? namesToday : null,
    ethereum,
  });
  const { data: todayVotes } = useQuery({
    queryKey: ["l1-voting", "votes-now", token, namesToday],
    queryFn: () =>
      l2!.readContract({
        address: token,
        abi: GET_VOTES_ABI,
        functionName: "getVotes",
        args: [namesToday!],
      }),
    enabled: !!l2 && !!namesToday,
  });
  const todayStatus = namesPairSide ? pairing?.status : todayPairing?.status;
  // Whether today's pairing counts couldn't be read: the page says so instead of guessing.
  const todayFailed = !namesPairSide && !todayPairing && !!todayPairingError;
  const ethereumToday: EthereumToday | null = namesToday
    ? {
        source: namesToday,
        own: !namesOther,
        votes: todayVotes,
        counts: !namesOther
          ? true
          : todayStatus === undefined
            ? undefined
            : todayStatus === "paired" || todayStatus === "signing",
      }
    : null;
  // The Safes listed: the first ones found, and always the one on screen. "Show more" lists more.
  const shownSafes = useMemo(
    () =>
      safes.filter(
        (safe, i) =>
          i < safesShown ||
          (!!arbitrum && isAddressEqual(safe, arbitrum)) ||
          (!!forSafe && isAddressEqual(safe, forSafe))
      ),
    [safes, safesShown, arbitrum, forSafe]
  );
  const hiddenSafes = safes.length - shownSafes.length;
  // Voting power now of every address that named this wallet, in one call, to list the ones with
  // the most first. Unread ones go last; if the call fails, the indexer's order stays.
  const { data: namedByVotes } = useQuery({
    queryKey: ["l1-voting", "named-by-votes", token, namedBy],
    queryFn: async () => {
      const results = await l2!.multicall({
        multicallAddress: deployment.multicall3,
        allowFailure: true,
        contracts: namedBy.map((a) => ({
          address: token,
          abi: GET_VOTES_ABI,
          functionName: "getVotes" as const,
          args: [a] as const,
        })),
      });
      return new Map(
        namedBy.map((a, i) => {
          const r = results[i];
          return [a.toLowerCase(), r?.status === "success" ? r.result : null];
        })
      );
    },
    enabled: !!l2 && namedBy.length > 0,
    staleTime: 60_000,
    retry: false,
  });
  const sortedNamedBy = useMemo(() => {
    const power = (a: Address) => namedByVotes?.get(a.toLowerCase()) ?? null;
    return [...namedBy].sort((a, b) => {
      const pa = power(a);
      const pb = power(b);
      if (pa === pb) return 0;
      if (pa === null) return 1;
      if (pb === null) return -1;
      return pa > pb ? -1 : 1;
    });
  }, [namedBy, namedByVotes]);
  // The addresses that named this wallet listed: the first ones, and always the one on screen.
  const shownNamedBy = useMemo(
    () =>
      sortedNamedBy.filter(
        (a, i) =>
          i < namedByShown || (!!arbitrum && isAddressEqual(a, arbitrum))
      ),
    [sortedNamedBy, namedByShown, arbitrum]
  );
  // Voting power now of every address the page lists: the Safes this wallet owns and the addresses
  // that named it.
  const listed = useMemo(() => {
    const out: Address[] = [];
    for (const a of [...shownSafes, ...shownNamedBy])
      if (!out.some((b) => isAddressEqual(a, b))) out.push(a);
    return out;
  }, [shownSafes, shownNamedBy]);
  // One read per address: one that fails leaves only its own amount blank.
  const listedVotes = useQueries({
    queries: listed.map((a) => ({
      queryKey: ["l1-voting", "votes-now-listed", token, a],
      queryFn: () =>
        l2!.readContract({
          address: token,
          abi: GET_VOTES_ABI,
          functionName: "getVotes",
          args: [a],
        }),
      enabled: !!l2,
    })),
    combine: (results) =>
      new Map(listed.map((a, i) => [a.toLowerCase(), results[i]?.data])),
  });

  const onSettled = useCallback(() => {
    void refetchPairing();
    void refetchIndexed();
    void queryClient.invalidateQueries({ queryKey: ["l1-voting", "l1-claim"] });
    void queryClient.invalidateQueries({ queryKey: ["l1-voting", "l2-claim"] });
  }, [refetchPairing, refetchIndexed, queryClient]);
  const { states, busy, run } = useTxActions(
    onSettled,
    `${arbitrum}-${ethereum}`
  );

  // An action keeps the pair through the wallet switch that usually follows.
  const pinCurrent = () => {
    if (pair && !userPair) edit(pair);
  };

  const nameEthereum = () => {
    pinCurrent();
    return run(
      "name-ethereum",
      {
        label: "name your Ethereum address on Arbitrum One",
        chainName: "Arbitrum One",
        chainId: l2Id,
      },
      async (sent, queued) => {
        await ensureL2.ensure();
        const hash = await writeContractAsync({
          address: deployment.l2DelegateMapping,
          abi: DelegateMappingAbi,
          functionName: "claim",
          args: [ethereum!],
          chainId: l2Id,
        });
        // A Safe answers with its queue's hash: its signers execute it in Safe{Wallet}, and the
        // pairing read shows the step done once they have.
        if (!pairing!.arbitrumSigns) {
          queued();
          toast.success("Sent to the Safe's queue");
          return;
        }
        sent(hash);
        const receipt = await waitForSentTx(l2!, hash);
        // After a speed-up the repriced copy is the one mined: link that.
        if (receipt.transactionHash !== hash) sent(receipt.transactionHash);
        if (receipt.status !== "success")
          throw new Error("Transaction failed on chain");
        toast.success(
          ethereum === zeroAddress
            ? "Removed on Arbitrum One"
            : "Named on Arbitrum One"
        );
      }
    );
  };

  const nameArbitrum = () => {
    pinCurrent();
    return run(
      "name-arbitrum",
      {
        label: "name your Arbitrum address on Ethereum",
        chainName: "Ethereum",
        chainId: l1Id,
      },
      async (sent, queued) => {
        await ensureL1.ensure();
        // A contract on Ethereum (a Safe there) queues the step instead of sending it.
        const queues = !signsWithOwnKey(await l1!.getCode({ address }));
        const hash = await writeContractAsync({
          address: deployment.l1DelegateMapping,
          abi: DelegateMappingAbi,
          functionName: "claim",
          args: [arbitrum!],
          chainId: l1Id,
        });
        if (queues) {
          queued();
          toast.success("Sent to the Safe's queue");
          return;
        }
        sent(hash);
        const receipt = await waitForSentTx(l1!, hash);
        // After a speed-up the repriced copy is the one mined: link that.
        if (receipt.transactionHash !== hash) sent(receipt.transactionHash);
        if (receipt.status !== "success")
          throw new Error("Transaction failed on chain");
        toast.success("Named on Ethereum");
      }
    );
  };

  // Option 1 of step 2's notes: the wallet moves its own ARB to the Arbitrum One side, so that
  // address's voting power, which this wallet votes with on Ethereum, includes it.
  const delegateToArbitrum = () => {
    pinCurrent();
    return run(
      "delegate-to-arbitrum",
      {
        label: "delegate your ARB",
        chainName: "Arbitrum One",
        chainId: l2Id,
      },
      async (sent, queued) => {
        await ensureL2.ensure();
        // A contract wallet on Arbitrum One (a Safe there) queues it for its signers.
        const queues = !signsWithOwnKey(await l2!.getCode({ address }));
        const hash = await writeContractAsync({
          address: token,
          abi: TOKEN_DELEGATION_ABI,
          functionName: "delegate",
          args: [arbitrum!],
          chainId: l2Id,
        });
        if (queues) {
          queued();
          toast.success("Sent to the Safe's queue");
          return;
        }
        sent(hash);
        const receipt = await waitForSentTx(l2!, hash);
        // After a speed-up the repriced copy is the one mined: link that.
        if (receipt.transactionHash !== hash) sent(receipt.transactionHash);
        if (receipt.status !== "success")
          throw new Error("Transaction failed on chain");
        void queryClient.invalidateQueries({
          queryKey: ["l1-voting", "votes-now"],
        });
        void queryClient.invalidateQueries({
          queryKey: ["l1-voting", "own-delegation"],
        });
        toast.success(`Delegated your ARB to ${shortenAddress(arbitrum!)}`);
      }
    );
  };

  if (!pair) {
    const claimsError = ownEthereumSide.error ?? ownArbitrumSide.error;
    if (!claimsError) return <L1RegistrationSkeleton />;
    return (
      <Card variant="glass">
        <CardContent className="space-y-3 pt-6">
          <p
            className="text-sm text-destructive"
            data-testid="l1-reg-claims-error"
          >
            Couldn&apos;t read this wallet&apos;s pairing from the chains:{" "}
            {claimsError.message}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void ownEthereumSide.refetch();
              void ownArbitrumSide.refetch();
            }}
          >
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  const status = pairing?.status;
  const isOwner = !!owners && owners.some((o) => isAddressEqual(o, address));
  const arbitrumIsWallet = !!arbitrum && isAddressEqual(arbitrum, address);
  const ethereumIsWallet = !!ethereum && isAddressEqual(ethereum, address);
  // Set up for a Safe (picked under "Set up voting for", signed in acting as it, or as its owner
  // for another Ethereum wallet): the page acts for its Arbitrum One side. An owner picking the Safe
  // as the voting power source for itself doesn't: the wallet votes.
  const actsForArbitrum =
    !!arbitrum &&
    !arbitrumIsWallet &&
    ((!!actingSafe && isAddressEqual(actingSafe, arbitrum)) ||
      (!!forSafe && isAddressEqual(forSafe, arbitrum)) ||
      (isOwner && !ethereumIsWallet));
  const sameWallet = arbitrumIsWallet && ethereumIsWallet;
  // "Broken" and "Signs per proposal" come from the Ethereum side's own claim, which any address
  // can send. They show only when this wallet is that side; otherwise the pair is half done.
  const badgeStatus =
    !ethereumIsWallet && (status === "broken" || status === "signing")
      ? "half"
      : status;
  // Signers of the Safe on screen this wallet acts for, from its owners read or the Safes found.
  const arbitrumSigners =
    (isOwner ? owners!.length : undefined) ??
    (arbitrum ? signersOf(arbitrum) : undefined);
  // Who the page sets up. "voter": the wallet votes on Ethereum and picks whose voting power.
  // "holder": the wallet, or a Safe it owns, holds the voting power and picks the wallet that votes
  // with it. "other": a linked pair with neither side this wallet; both sides show, with Change.
  const mode: "voter" | "holder" | "other" =
    ethereumIsWallet && !actsForArbitrum
      ? "voter"
      : arbitrumIsWallet || actsForArbitrum
        ? "holder"
        : "other";
  const inputOpen = (side: Side) =>
    choosing === side || (mode === "other" && pair[side] === "");
  // Step 1 overwrites (or, naming the zero address, removes) whatever the Arbitrum address names
  // today. That pairing stops counting on new proposals and takes about 7 days to restore, so it
  // is spelled out in full and confirmed first.
  const arbitrumNamesNow =
    pairing?.arbitrumNames ??
    (arbitrumClaim.isSuccess ? nonZero(arbitrumClaim.data) : null);
  // With no pairing to read it from, a failed read leaves what it names unknown, not none.
  const arbitrumClaimFailed = !pairing && arbitrumClaim.isError;
  const replacesArbitrumSide =
    !!arbitrumNamesNow &&
    !!ethereum &&
    !isAddressEqual(arbitrumNamesNow, ethereum);
  const pairKey = `${arbitrum}-${ethereum}`;
  // Step 1 lets the Ethereum side vote with the Arbitrum One side's voting power. When that's an
  // address other than this wallet, the user ticks that it's theirs, or that they confirmed it with
  // its owner, before step 1 can be sent.
  const needsHandoverCheck =
    !!ethereum && ethereum !== zeroAddress && !ethereumIsWallet;
  const handoverChecked = handoverCheckedFor === pairKey;
  const step1Ready =
    (!replacesArbitrumSide || replaceConfirmedFor === pairKey) &&
    (!needsHandoverCheck || handoverChecked);
  const revoked = !arbitrumNamesNow && !!indexed?.l2Claim?.revoked;
  // The indexer's record speaks for the claim on screen only when it names the same address:
  // right after a new claim it can still describe the one before.
  const indexedClaim =
    indexed?.l2Claim &&
    arbitrumNamesNow &&
    isAddress(indexed.l2Claim.l1Address) &&
    isAddressEqual(indexed.l2Claim.l1Address, arbitrumNamesNow)
      ? indexed.l2Claim
      : null;
  const provable = indexedClaim ? indexed?.l2ClaimProvable : null;
  const visibleBy =
    l2ChainId() === ARBITRUM_CHAIN_ID && indexedClaim?.timestamp
      ? new Date(
          (indexedClaim.timestamp + ARBITRUM_CONFIRMATION_DAYS * 86_400) * 1000
        ).toLocaleDateString()
      : null;
  const E = ethereum ? <AddressName address={ethereum} on="ethereum" /> : null;
  const A = arbitrum ? <AddressName address={arbitrum} on="arbitrum" /> : null;
  const fmt = (value: bigint | undefined) =>
    value === undefined ? "…" : `${formatVotingPower(value)} ARB`;

  // The wallet's own voting power: the part it holds and can delegate, and the part others
  // delegated to it, which only they can move.
  const movable =
    ownVotes === undefined
      ? undefined
      : movableVotes(ownVotes, ownDelegation, address);
  const fromOthers =
    ownVotes === undefined || movable === undefined
      ? undefined
      : ownVotes - movable;
  // ARB the wallet already delegates to the Arbitrum One side: combining is half done.
  const delegatedToArbitrum =
    ownDelegation &&
    arbitrum &&
    !arbitrumIsWallet &&
    isAddressEqual(ownDelegation.delegatesTo, arbitrum)
      ? ownDelegation.balance
      : undefined;
  const alreadyDelegated =
    delegatedToArbitrum !== undefined && delegatedToArbitrum > BigInt(0);
  // Delegating the ARB it holds is offered only for an address the user chose: one they entered
  // under "Another Arbitrum One address…", a Safe the session came through, or a Safe whose
  // threshold this wallet's signature meets alone. An address that only named this wallet, or
  // came in a link, isn't one: anyone can name any address.
  const arbitrumFromSession =
    !!arbitrum &&
    ((!!actingSafe && isAddressEqual(actingSafe, arbitrum)) ||
      (session?.safes ?? []).some(
        (safe) => isAddress(safe) && isAddressEqual(safe, arbitrum)
      ));
  const offerCombine =
    !!arbitrum &&
    ((!!typedArbitrum && isAddressEqual(typedArbitrum, arbitrum)) ||
      arbitrumFromSession ||
      (isOwner && (owners!.length === 1 || arbitrumThreshold.data === 1)));
  // Not offered: say how to get the offer, once a Safe's threshold is known (or unreadable).
  const combineHint =
    !offerCombine &&
    owners !== undefined &&
    !(isOwner && arbitrumThreshold.isPending);
  // A tick counts only while it's offered and there's ARB to move: `delegate` moves the whole
  // balance, so with nothing movable the step would understate what it sends.
  const combine =
    mode === "voter" &&
    !arbitrumIsWallet &&
    (alreadyDelegated ||
      (offerCombine &&
        movable !== undefined &&
        movable > BigInt(0) &&
        !!combineFor &&
        !!arbitrum &&
        isAddressEqual(combineFor, arbitrum)));

  const chooser = (side: Side) => {
    const value = typed.trim();
    const invalid = value !== "" && !isAddress(value);
    const submit = () => {
      if (!isAddress(value)) return;
      if (side === "arbitrum") setTypedArbitrum(getAddress(value));
      edit({ ...pair, [side]: getAddress(value) });
      setChoosing(null);
      setTyped("");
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
            value={typed}
            aria-invalid={invalid}
            onChange={(e) => setTyped(e.target.value)}
            className="min-w-0 flex-1 font-mono text-sm"
            autoFocus
          />
          <Button
            type="submit"
            size="sm"
            data-testid={`${testId}-continue`}
            disabled={!isAddress(value)}
          >
            Continue
          </Button>
          {(pair[side] !== "" || (side === "ethereum" && restorable)) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                if (side === "ethereum" && restorable) {
                  setUserPair(restorable.userPair);
                  if (restorable.draft)
                    saveDraft(restorable.draft, !!restorable.draft.fromLink);
                  else clearDraft();
                  setLinked(
                    restorable.draft?.fromLink ? restorable.draft : null
                  );
                  setBeforeChange(null);
                }
                setChoosing(null);
                setTyped("");
              }}
            >
              Cancel
            </Button>
          )}
        </div>
        {invalid && (
          <p className="text-xs text-destructive">Enter a full address.</p>
        )}
        {side === "ethereum" && actsForArbitrum && (
          <p className="text-xs text-muted-foreground">
            To remove the Ethereum address the Safe names, enter{" "}
            <code>{zeroAddress}</code>.
          </p>
        )}
      </form>
    );
  };

  // A wallet that owns a Safe picks whose voting power it sets up: this wallet's, or a Safe's.
  const setUpFor = () => {
    if (safes.length === 0) return null;
    // No option is picked for a pair whose Arbitrum One side is neither this wallet nor a Safe it
    // signs for.
    const thirdArbitrum =
      !!arbitrum &&
      !arbitrumIsWallet &&
      !isOwner &&
      !safes.some((safe) => isAddressEqual(safe, arbitrum));
    const viewing =
      actsForArbitrum && arbitrum ? arbitrum : thirdArbitrum ? null : address;
    const options = [
      { address, label: <>This wallet</> },
      ...shownSafes.map((safe) => ({
        address: safe,
        label: <>Safe {shortenAddress(safe)}</>,
      })),
    ];
    return (
      <div
        className="flex flex-wrap items-center gap-3 text-sm"
        data-testid="l1-reg-whose"
      >
        <span className="text-muted-foreground" id="l1-reg-whose-label">
          Set up voting for
        </span>
        <div
          role="radiogroup"
          aria-labelledby="l1-reg-whose-label"
          className="inline-flex flex-wrap rounded-md border border-border p-0.5"
        >
          {options.map((option) => {
            const selected =
              !!viewing && isAddressEqual(option.address, viewing);
            return (
              <button
                key={option.address}
                type="button"
                role="radio"
                aria-checked={selected}
                data-testid={`l1-reg-whose-${option.address.toLowerCase()}`}
                disabled={!!busy || picking}
                onClick={() => {
                  if (!selected) void pick(option.address);
                }}
                className={`rounded px-3 py-1 text-sm ${
                  selected
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        {hiddenSafes > 0 && (
          <button
            type="button"
            data-testid="l1-reg-safes-more"
            className="text-xs text-muted-foreground underline"
            onClick={() => setSafesShown((n) => n + SAFES_SHOWN)}
          >
            Show more ({hiddenSafes} not shown)
          </button>
        )}
      </div>
    );
  };

  // "Find my Safes": the service hears this wallet's address only after this click.
  const findSafes = () => {
    if (!safeService) return null;
    const found = safes.some((safe) =>
      serviceSafesList?.some((listed) => isAddressEqual(listed, safe))
    );
    const looking =
      serviceSafes.isFetching ||
      (!!serviceSafesList?.length && ownedSafes.isFetching);
    if (findSafesAsked && !looking && serviceSafes.isSuccess && found)
      return null;
    if (findSafesAsked && looking)
      return (
        <p
          className="text-sm text-muted-foreground"
          data-testid="l1-reg-find-safes-loading"
        >
          Looking for Safes…
        </p>
      );
    if (findSafesAsked && serviceSafes.isSuccess && !serviceSafesList?.length)
      return (
        <p
          className="text-sm text-muted-foreground"
          data-testid="l1-reg-find-safes-none"
        >
          Found no Safes that list this wallet as a signer.
        </p>
      );
    return (
      <div className="space-y-2">
        {findSafesAsked && serviceSafes.isSuccess && (
          // Listed, but no owner check confirmed one: a failed read or a stale list.
          <p
            className="text-sm text-muted-foreground"
            data-testid="l1-reg-find-safes-unconfirmed"
          >
            Couldn&apos;t confirm on Arbitrum One that this wallet signs for the
            Safes the service lists.
          </p>
        )}
        {findSafesAsked && serviceSafes.isError && (
          <p
            className="text-sm text-destructive"
            data-testid="l1-reg-find-safes-error"
          >
            Couldn&apos;t look for Safes: {serviceSafes.error.message}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Button
            variant="outline"
            size="sm"
            data-testid="l1-reg-find-safes"
            onClick={() =>
              findSafesAsked
                ? void Promise.all([
                    serviceSafes.refetch(),
                    ownedSafes.refetch(),
                  ])
                : setFindSafesAsked(true)
            }
          >
            Find my Safes
          </Button>
          <span
            className="text-xs text-muted-foreground"
            data-testid="l1-reg-find-safes-note"
          >
            Looks for Safes that list this wallet as a signer. This sends this
            wallet&apos;s address to the Safe Transaction Service.
          </span>
        </div>
      </div>
    );
  };

  // What the wallet names on Ethereum: an EOA naming another address there doesn't vote from
  // itself, whatever it names on Arbitrum One.
  const ownEthereumNames = nonZero(ownEthereumSide.data);
  const ownNamesOtherOnEthereum =
    !!ownEthereumNames && !isAddressEqual(ownEthereumNames, address);
  // The Ethereum address an EOA wallet names on Arbitrum One, when not itself: that address can
  // vote with the wallet's voting power too, until the wallet names itself instead.
  const ownArbitrumNames = nonZero(ownArbitrumSide.data);
  const ownNamesOtherOnArbitrum =
    ownArbitrumNames &&
    !isAddressEqual(ownArbitrumNames, address) &&
    signsWithOwnKey(ownArbitrumCode.data)
      ? ownArbitrumNames
      : null;

  // What's in place today, before any change.
  const today = (() => {
    if (mode === "voter") {
      if (!ethereumToday) return null;
      return {
        warn: ethereumToday.counts === false,
        text: (
          <EthereumTodayText
            today={ethereumToday}
            signing={todayStatus === "signing"}
            failed={todayFailed}
            alsoVotes={ownNamesOtherOnArbitrum}
          />
        ),
      };
    }
    if (
      mode !== "holder" ||
      !arbitrum ||
      arbitrumClaim.isPending ||
      arbitrumClaimFailed
    )
      return null;
    const holder = arbitrumIsWallet ? "This wallet" : A;
    return {
      warn: false,
      text: arbitrumNamesNow ? (
        <>
          {holder} names{" "}
          <AddressName address={arbitrumNamesNow} on="ethereum" /> as its
          Ethereum wallet.
        </>
      ) : arbitrumIsWallet && signsWithOwnKey(ownArbitrumCode.data) ? (
        ownNamesOtherOnEthereum ? (
          <>
            This wallet names no other Ethereum wallet, but on Ethereum it names{" "}
            <AddressName address={ownEthereumNames!} on="arbitrum" />, so its
            votes there don&apos;t use its own voting power.
          </>
        ) : (
          "This wallet names no other Ethereum wallet: it votes on Ethereum from itself."
        )
      ) : (
        <>
          {holder} names no Ethereum wallet, so its voting power isn&apos;t used
          on Ethereum.
        </>
      ),
    };
  })();

  // Voting power from, for a wallet that votes: its own, what it uses today, addresses that named
  // it, Safes it owns, and the pair's Arbitrum One side.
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
      ethereumToday?.own ? current : undefined,
      {
        sub:
          ownVotes === BigInt(0)
            ? "None on Arbitrum One"
            : movable === undefined || fromOthers === undefined
              ? undefined
              : fromOthers === BigInt(0)
                ? "All of it from ARB you hold"
                : movable === BigInt(0)
                  ? "All of it delegated to you by other holders"
                  : `${fmt(movable)} you hold + ${fmt(fromOthers)} delegated to you by others`,
      }
    );
    if (ethereumToday && !ethereumToday.own)
      addSource(
        ethereumToday.source,
        nameOf(ethereumToday.source),
        ethereumToday.counts === undefined ? undefined : current,
        ethereumToday.counts === false
          ? {
              sub: "Doesn't count today: it doesn't name this wallet back on Arbitrum One.",
              warn: true,
            }
          : undefined
      );
    for (const a of shownNamedBy)
      addSource(a, nameOf(a), { text: NAMED_THIS_WALLET });
    for (const a of shownSafes) {
      const signers = signersOf(a);
      addSource(
        a,
        nameOf(a),
        signers ? { text: signersText(signers) } : undefined
      );
    }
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
      ? ownVotes
      : arbitrum && isAddressEqual(a, arbitrum)
        ? votingPower
        : ethereumToday && isAddressEqual(a, ethereumToday.source)
          ? todayVotes
          : listedVotes.get(a.toLowerCase());
  // Addresses that named this wallet and aren't listed yet.
  const hiddenNamedBy = namedBy.filter(
    (a) => !sources.some((o) => isAddressEqual(o.address, a))
  ).length;

  // Under a picked source other than the wallet: adding the ARB the wallet holds to it.
  const combineSection =
    mode !== "voter" ||
    !arbitrum ||
    arbitrumIsWallet ? null : alreadyDelegated ? (
      <p className="mt-3 flex gap-2 text-sm" data-testid="l1-reg-combine-done">
        <Check
          className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500"
          aria-hidden
        />
        <span>
          You delegate the {fmt(delegatedToArbitrum)} you hold to {A}, so you
          vote on Ethereum with both.
        </span>
      </p>
    ) : movable !== undefined && movable > BigInt(0) && combineHint ? (
      <p
        className="mt-3 flex gap-2 text-xs text-muted-foreground"
        data-testid="l1-reg-combine-other-signers"
      >
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>
          {owners?.length
            ? isOwner
              ? "This Safe has other signers. "
              : "This wallet is not a signer of this Safe. "
            : ""}
          To also delegate the ARB you hold to it, enter its address under
          &quot;Another Arbitrum One address…&quot;.
        </span>
      </p>
    ) : movable !== undefined && movable > BigInt(0) && offerCombine ? (
      <label
        className="mt-3 flex cursor-pointer gap-2.5 text-sm"
        data-testid="l1-reg-combine"
      >
        <input
          type="checkbox"
          checked={combine}
          onChange={(e) => setCombineFor(e.target.checked ? arbitrum : null)}
          className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]"
        />
        <span>
          Also delegate the {fmt(movable)} you hold to {A}
          <span className="block text-xs text-muted-foreground">
            Then you vote on Ethereum with both. Delegation isn&apos;t per
            chain: {A} votes with it on Arbitrum One too, and you don&apos;t.
            {fromOthers !== undefined && fromOthers > BigInt(0) && (
              <>
                {" "}
                The {fmt(fromOthers)} other holders delegated to you stays with
                you: only they can move it.
              </>
            )}
          </span>
        </span>
      </label>
    ) : ownVotes !== undefined &&
      ownVotes > BigInt(0) &&
      movable === BigInt(0) ? (
      <p
        className="mt-3 flex gap-2 text-xs text-muted-foreground"
        data-testid="l1-reg-combine-unavailable"
      >
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>
          You can&apos;t add your voting power to {A}&apos;s: all{" "}
          {fmt(ownVotes)} of it was delegated to you by other holders, and only
          they can move it. On Ethereum you vote with one or the other.
        </span>
      </p>
    ) : null;

  // Voting wallet, for a holder: who it names today, the connected wallet (for a Safe), the wallet
  // itself (for an EOA, which then votes from itself), and the pair's Ethereum side.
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
  const holderSigns = arbitrumIsWallet && signsWithOwnKey(ownArbitrumCode.data);
  if (mode === "holder" && arbitrum) {
    if (holderSigns)
      addVoter({
        address,
        label: "This wallet itself",
        tags:
          (!arbitrumNamesNow || isAddressEqual(arbitrumNamesNow, address)) &&
          !ownNamesOtherOnEthereum &&
          !arbitrumClaimFailed
            ? [current]
            : [],
        sub: "It votes on Ethereum from itself.",
      });
    else if (!arbitrumNamesNow)
      addVoter({
        address: null,
        label: "None yet",
        tags: arbitrumClaimFailed ? [] : [current],
        sub: "Its voting power isn't used on Ethereum.",
      });
    if (arbitrumNamesNow)
      addVoter({
        address: arbitrumNamesNow,
        label: (
          <AddressName address={arbitrumNamesNow} on="ethereum" link={false} />
        ),
        tags: [current],
      });
    if (!arbitrumIsWallet)
      addVoter({
        address,
        label: <AddressName address={address} on="ethereum" link={false} />,
        tags: [],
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
    setChoosing(null);
    setTyped("");
    if (!arbitrum) return;
    if (a && arbitrumIsWallet && isAddressEqual(a, address)) return selectOwn();
    edit({ arbitrum, ethereum: a ?? "" });
  };
  const selectSource = (a: Address) => {
    setChoosing(null);
    setTyped("");
    if (isAddressEqual(a, address)) return selectOwn();
    edit({ arbitrum: a, ethereum: address });
  };

  // After this: what each side votes with once the To do list is done.
  const theirsLabel = arbitrum
    ? `${shortenAddress(arbitrum)}'s voting power`
    : "Their voting power";
  const afterThis = (() => {
    if (mode === "voter" && arbitrum) {
      const adds =
        combine && !alreadyDelegated && movable !== undefined
          ? movable
          : BigInt(0);
      const onEthereum = arbitrumIsWallet
        ? ownVotes
        : votingPower === undefined
          ? undefined
          : votingPower + adds;
      const onArbitrum = ownVotes === undefined ? undefined : ownVotes - adds;
      const vp = votingPower ?? BigInt(0);
      const own = ownVotes ?? BigInt(0);
      const parts: { part: Part; value: bigint; label: string }[] =
        arbitrumIsWallet
          ? []
          : alreadyDelegated
            ? [
                {
                  part: "yours",
                  value: delegatedToArbitrum!,
                  label: "The ARB you hold",
                },
                {
                  part: "theirs",
                  value:
                    vp > delegatedToArbitrum!
                      ? vp - delegatedToArbitrum!
                      : BigInt(0),
                  label: theirsLabel,
                },
                {
                  part: "unused",
                  value: own,
                  label: "Delegated to you by others, not used",
                },
              ]
            : combine && movable !== undefined
              ? [
                  { part: "yours", value: movable, label: "The ARB you hold" },
                  { part: "theirs", value: vp, label: theirsLabel },
                  {
                    part: "unused",
                    value: own - movable,
                    label: "Delegated to you by others, not used",
                  },
                ]
              : [
                  {
                    part: "unused",
                    value: own,
                    label: "Your voting power, not used",
                  },
                  { part: "theirs", value: vp, label: theirsLabel },
                ];
      return (
        <div className="space-y-2.5">
          <div className="grid gap-2 sm:grid-cols-2">
            <Tile
              chain="arbitrum"
              who="You vote with"
              value={fmt(onArbitrum)}
              testId="l1-reg-after-arbitrum"
            />
            <Tile
              chain="ethereum"
              who="You vote with"
              value={fmt(onEthereum)}
              testId="l1-reg-after-ethereum"
            />
          </div>
          {parts.length > 0 && (
            <PowerBar
              parts={parts.map((p) => ({ ...p, amount: fmt(p.value) }))}
            />
          )}
        </div>
      );
    }
    if (!arbitrum) return null;
    const holder = arbitrumIsWallet ? "This wallet" : shortenAddress(arbitrum);
    const voter =
      ethereum && ethereum !== zeroAddress
        ? ethereumIsWallet
          ? "This wallet"
          : shortenAddress(ethereum)
        : null;
    return (
      <div className="space-y-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <Tile
            chain="arbitrum"
            who={`${holder} votes with`}
            value={fmt(votingPower)}
            testId="l1-reg-after-arbitrum"
          />
          <Tile
            chain="ethereum"
            who={voter ? `${voter} votes with` : "Nobody votes with it"}
            value={voter ? fmt(votingPower) : "Not used"}
            testId="l1-reg-after-ethereum"
          />
        </div>
        {voter &&
          ethereumIsWallet &&
          !arbitrumIsWallet &&
          ownVotes !== undefined &&
          ownVotes > BigInt(0) && (
            <p className="flex gap-2 text-xs text-muted-foreground">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                This wallet&apos;s own {fmt(ownVotes)} of voting power is then
                not used on Ethereum. To keep it, pick another Ethereum wallet
                for {A}.
              </span>
            </p>
          )}
      </div>
    );
  })();

  // The To do list: the transactions the choice needs, in order. A wallet voting with its own
  // voting power needs a step only to undo what it names today.
  const ready = !!pairing && !!arbitrum && !!ethereum && status !== "same";
  // Naming the zero address removes the claim: done once the Arbitrum One side names nobody.
  const removed =
    ethereum === zeroAddress && !!pairing && !pairing.arbitrumNames;
  const step1Done = sameWallet
    ? !arbitrumNamesNow || isAddressEqual(arbitrumNamesNow, address)
    : !!pairing?.arbitrumSideOk || removed;
  const step2Done = sameWallet
    ? !pairing?.ethereumNames || isAddressEqual(pairing.ethereumNames, address)
    : !!pairing?.ethereumSideOk;
  // A done row links the transaction that did it: the one sent from this page, else the indexer's
  // record of the claim on screen. The indexer doesn't record delegations, so the delegate row
  // links only one sent from this page.
  const sentTx = (id: string) =>
    states[id]?.phase === "done" ? states[id].hash : undefined;
  const indexedTx = (claim: { txHash: Hex } | null | undefined) =>
    claim && isHash(claim.txHash) ? claim.txHash : undefined;
  const step1Tx = sentTx("name-ethereum") ?? indexedTx(indexedClaim);
  const step2Tx =
    sentTx("name-arbitrum") ??
    indexedTx(
      indexed?.l1Claimers?.find(
        (c) =>
          !!ethereum &&
          isAddress(c.l1Address) &&
          isAddressEqual(c.l1Address, ethereum)
      )
    );
  const delegateTx = sentTx("delegate-to-arbitrum");
  const showStep1 = ready && !(sameWallet && step1Done) && !removed;
  const showStep2 =
    ready && ethereum !== zeroAddress && !(sameWallet && step2Done);
  const showDelegate = combine && !!arbitrum;

  const step2Action = pairing && !step2Done && ethereum !== zeroAddress && (
    <>
      {!sameWallet && (
        <p
          className="text-xs text-muted-foreground"
          data-testid="l1-reg-step2-optional"
        >
          Optional: the vote panel does this step for you when {E} first votes
          on Ethereum, as one more Ethereum transaction.{" "}
          <WhyStepTwoIsOptional />
        </p>
      )}
      {!sameWallet && !pairing.arbitrumSideOk ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="l1-reg-step2-waits"
        >
          Available after the step above.
        </p>
      ) : ethereumIsWallet ? (
        <>
          {pairing.ethereumNames && (
            <Notice testId="l1-reg-replaces">
              This replaces your current pairing with{" "}
              <AddressName address={pairing.ethereumNames} on="arbitrum" />
              {todayVotes !== undefined && (
                <> ({formatVotingPower(todayVotes)} ARB now)</>
              )}
              . On new proposals voted on Ethereum, its votes use{" "}
              {sameWallet ? "its own" : <>{A}&apos;s</>} voting power
              {votingPower !== undefined && (
                <> ({formatVotingPower(votingPower)} ARB now)</>
              )}{" "}
              instead. Proposals already open keep the old one.
            </Notice>
          )}
          <TxButton
            data-testid="l1-reg-l1-submit"
            state={states["name-arbitrum"]}
            idle={
              sameWallet
                ? "Name this wallet as its own Arbitrum One address"
                : `Name ${shortenAddress(arbitrum!)} as your Arbitrum One address`
            }
            note={
              ensureL1.isWrongNetwork
                ? "Ethereum transaction. Your wallet switches to Ethereum first."
                : "Ethereum transaction"
            }
            queueHref={safeAppHref(l1Id, address, "queue")}
            disabled={!!busy}
            onClick={() => void nameArbitrum()}
          />
        </>
      ) : (
        <SwitchWallet
          testId="l1-reg-switch-ethereum"
          text={<>Next: connect {E} on Ethereum.</>}
          onSwitch={() => open()}
        />
      )}
    </>
  );

  const step1Body = pairing && (
    <>
      <p
        className="text-xs text-muted-foreground"
        data-testid="l1-reg-l2-claim"
        data-names={arbitrumNamesNow ?? undefined}
        hidden={step1Done && !step1Tx}
      >
        {step1Done ? (
          step1Tx && <TxLink hash={step1Tx} chainId={l2Id} />
        ) : arbitrumNamesNow ? (
          <>
            Today it names{" "}
            <AddressName address={arbitrumNamesNow} on="ethereum" />.
          </>
        ) : revoked ? (
          "Not done: it names nobody (removed)."
        ) : (
          "Not done yet."
        )}
      </p>
      {step1Done && arbitrumNamesNow && !sameWallet && (
        <p className="text-xs text-muted-foreground">
          Confirmed on Ethereum <HowEthereumReads />:{" "}
          <span data-testid="l1-reg-provable">
            {provable
              ? "Yes. Ethereum can read this step now."
              : provable === false
                ? `Not yet. Ethereum can read this step about ${ARBITRUM_CONFIRMATION_DAYS} days after it's made${visibleBy ? `, around ${visibleBy}` : ""} (up to ${ARBITRUM_CONFIRMATION_WORST_DAYS} days if confirmation is delayed).`
                : "Unknown"}
          </span>
        </p>
      )}
      {!step1Done && (
        <>
          <p
            className="flex gap-2 text-xs text-muted-foreground"
            data-testid="l1-reg-step1-wait"
          >
            <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              <span className="font-medium text-foreground">
                Takes about {ARBITRUM_CONFIRMATION_DAYS} days to count on
                Ethereum <HowEthereumReads />
              </span>{" "}
              Ethereum can use this step about {ARBITRUM_CONFIRMATION_DAYS} days
              after the transaction on Arbitrum One (up to{" "}
              {ARBITRUM_CONFIRMATION_WORST_DAYS} if confirmation is delayed).{" "}
              {sameWallet && pairing.arbitrumSigns && arbitrumNamesNow ? (
                // The wallet signs as itself; the address it names can vote too.
                <>
                  Until then, this wallet can still vote on Ethereum with its
                  own voting power by signing for each proposal, and{" "}
                  <AddressName address={arbitrumNamesNow} on="ethereum" /> can
                  vote with it too. On each proposal, whichever of the two votes
                  first uses it.
                </>
              ) : pairing.arbitrumSigns && !sameWallet ? (
                // An address with its own key can sign for the Ethereum wallet on each proposal.
                <>
                  Until then, votes from {E} on Ethereum use {A}&apos;s voting
                  power only on proposals {A} signs for, with the signing link
                  from the vote panel.
                </>
              ) : (
                <>
                  Until then, votes from {E} on Ethereum can&apos;t use {A}
                  &apos;s voting power. For a proposal voted on Ethereum
                  that&apos;s already up, do this within {
                    PAIRING_WINDOW_DAYS
                  }{" "}
                  days of its creation, or it won&apos;t count for that
                  proposal.
                </>
              )}
            </span>
          </p>
          {replacesArbitrumSide && (
            <div className="space-y-2">
              <Notice testId="l1-reg-arbitrum-replaces">
                On Arbitrum One, {A} names{" "}
                <a
                  href={addressExplorerHref(arbitrumNamesNow!, "ethereum")}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="break-all font-mono underline underline-offset-2"
                >
                  {arbitrumNamesNow}
                </a>{" "}
                today.{" "}
                {ethereum === zeroAddress ? (
                  "This step removes it."
                ) : (
                  <>
                    This step replaces it with{" "}
                    <a
                      href={addressExplorerHref(ethereum!, "ethereum")}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="break-all font-mono underline underline-offset-2"
                    >
                      {ethereum}
                    </a>
                    .
                  </>
                )}{" "}
                Votes from{" "}
                <AddressName address={arbitrumNamesNow!} on="ethereum" /> on
                Ethereum stop counting on new proposals, and switching back
                takes about {ARBITRUM_CONFIRMATION_DAYS} days.
              </Notice>
              {replaceConfirmedFor !== pairKey && (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="l1-reg-arbitrum-replace-confirm"
                  onClick={() => setReplaceConfirmedFor(pairKey)}
                >
                  {ethereum === zeroAddress ? "Remove it" : "Replace it"}
                </Button>
              )}
            </div>
          )}
          {needsHandoverCheck &&
            (arbitrumIsWallet ||
              (!pairing.arbitrumSigns && !!owners?.length)) && (
              <div
                data-testid="l1-reg-handover-check"
                className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
              >
                <p className="flex gap-2 font-medium">
                  <AlertTriangle
                    className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                    aria-hidden
                  />
                  Check this Ethereum address before you continue
                </p>
                <p
                  className="break-all pl-6 font-mono"
                  data-testid="l1-reg-handover-address"
                >
                  {ethereum}
                </p>
                <p className="pl-6">
                  This step lets it vote on Ethereum with{" "}
                  {arbitrumIsWallet ? "your" : <>{A}&apos;s</>} voting power
                  {votingPower !== undefined && (
                    <> ({fmt(votingPower)} now)</>
                  )}{" "}
                  on every new proposal, until{" "}
                  {arbitrumIsWallet ? "you name" : <>{A} names</>} another
                  Ethereum address. Only continue if it&apos;s your own Ethereum
                  wallet, or you confirmed it with its owner yourself. Being
                  sent a link or a message about it, or seeing it name{" "}
                  {arbitrumIsWallet ? "your address" : A} on Ethereum,
                  doesn&apos;t show who controls it.
                </p>
                <label className="flex cursor-pointer items-start gap-2 pl-6">
                  <input
                    type="checkbox"
                    data-testid="l1-reg-handover-confirm"
                    checked={handoverChecked}
                    disabled={!!busy}
                    onChange={(e) =>
                      setHandoverCheckedFor(e.target.checked ? pairKey : null)
                    }
                    className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]"
                  />
                  <span>
                    It&apos;s my Ethereum wallet, or I confirmed it with its
                    owner
                  </span>
                </label>
              </div>
            )}
          {arbitrumIsWallet ? (
            <TxButton
              data-testid="l1-reg-l2-submit"
              state={states["name-ethereum"]}
              idle={
                ethereum === zeroAddress
                  ? "Remove your Ethereum address"
                  : sameWallet
                    ? "Name this wallet as its own Ethereum address"
                    : `Name ${ethereum} as your Ethereum address`
              }
              note={
                !pairing.arbitrumSigns
                  ? `Arbitrum One transaction, sent to the Safe's queue in ${SAFE_WALLET}`
                  : ensureL2.isWrongNetwork
                    ? "Arbitrum One transaction. Your wallet switches to Arbitrum One first."
                    : "Arbitrum One transaction"
              }
              queueHref={safeAppHref(l2Id, arbitrum!, "queue")}
              disabled={!!busy || !step1Ready}
              onClick={() => void nameEthereum()}
            />
          ) : pairing.arbitrumSigns ? (
            <SwitchWallet
              testId="l1-reg-switch-arbitrum"
              text={<>Next: connect {A} on Arbitrum One.</>}
              onSwitch={() => open()}
            />
          ) : ownersLoading ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="l1-reg-safe-owners-loading"
            >
              Checking the Safe&apos;s owners…
            </p>
          ) : ownersError ? (
            <div className="space-y-2" data-testid="l1-reg-safe-owners-error">
              <p className="text-sm text-destructive">
                Couldn&apos;t read who owns {A}: {ownersError.message}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refetchOwners()}
              >
                Try again
              </Button>
            </div>
          ) : owners && owners.length > 0 ? (
            !step1Ready ? null : (
              <SafeHandoff
                safe={arbitrum!}
                ethereum={ethereum!}
                l2MappingAddress={deployment.l2DelegateMapping}
                l2ChainId={l2Id}
                onConnect={() => {
                  pinCurrent();
                  open();
                }}
              />
            )
          ) : (
            <p className="text-sm text-muted-foreground">
              {A} is a contract this page can&apos;t drive. Have it call{" "}
              <code className="text-xs">
                DelegateMapping.claim({shortenAddress(ethereum!)})
              </code>{" "}
              on Arbitrum One.
            </p>
          )}
        </>
      )}
    </>
  );

  type Row = {
    key: string;
    testId: string;
    chain: Side;
    done: boolean;
    title: ReactNode;
    optional?: boolean;
    body: ReactNode;
    call: ReactNode;
  };
  const rows: Row[] = [];
  if (showDelegate)
    rows.push({
      key: "delegate",
      testId: "l1-reg-step-delegate",
      chain: "arbitrum",
      done: alreadyDelegated,
      title: (
        <>
          On Arbitrum One, delegate the{" "}
          {fmt(alreadyDelegated ? delegatedToArbitrum : movable)} you hold to{" "}
          {A}
        </>
      ),
      body: alreadyDelegated ? (
        delegateTx && (
          <p className="text-xs text-muted-foreground">
            <TxLink hash={delegateTx} chainId={l2Id} />
          </p>
        )
      ) : (
        <TxButton
          data-testid="l1-reg-delegate-to-arbitrum"
          size="sm"
          state={states["delegate-to-arbitrum"]}
          idle={`Delegate ${formatVotingPower(movable ?? BigInt(0))} ARB to ${shortenAddress(arbitrum!)}`}
          note={
            ensureL2.isWrongNetwork
              ? "Arbitrum One transaction. Your wallet switches to Arbitrum One first."
              : "Arbitrum One transaction"
          }
          queueHref={safeAppHref(l2Id, address, "queue")}
          disabled={!!busy}
          onClick={() => void delegateToArbitrum()}
        />
      ),
      call: (
        <>
          <Call>delegate({arbitrum})</Call> on the ARB token on Arbitrum One
        </>
      ),
    });
  if (showStep1)
    rows.push({
      key: "arbitrum",
      testId: "l1-reg-step-arbitrum",
      chain: "arbitrum",
      done: step1Done,
      title:
        ethereum === zeroAddress ? (
          <>On Arbitrum One, {A} removes the Ethereum address it names</>
        ) : sameWallet ? (
          <>On Arbitrum One, this wallet names itself</>
        ) : (
          <>
            On Arbitrum One, {A} names {E} as its Ethereum address
          </>
        ),
      body: step1Body,
      call: (
        <>
          <Call>claim({ethereum})</Call> on the delegate mapping on Arbitrum
          One, sent by{" "}
          {arbitrumIsWallet ? "this wallet" : shortenAddress(arbitrum!)}
        </>
      ),
    });
  if (showStep2)
    rows.push({
      key: "ethereum",
      testId: "l1-reg-step-ethereum",
      chain: "ethereum",
      done: step2Done,
      optional: !sameWallet,
      title: sameWallet ? (
        <>On Ethereum, this wallet names itself</>
      ) : (
        <>
          On Ethereum, {E} names {A} as its Arbitrum One address
        </>
      ),
      body: step2Done ? (
        <>
          {step2Tx && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="l1-reg-l1-claim"
              data-names={pairing?.ethereumNames ?? undefined}
            >
              <TxLink hash={step2Tx} chainId={l1Id} />
            </p>
          )}
          {!ethereumIsWallet && !step1Done && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="l1-reg-l1-claim-unchecked"
            >
              {E} sent this on Ethereum. Any address can name any Arbitrum One
              address there, so it doesn&apos;t show who controls {E}.
            </p>
          )}
        </>
      ) : (
        <>
          <p
            className="text-xs text-muted-foreground"
            data-testid="l1-reg-l1-claim"
            data-names={pairing?.ethereumNames ?? undefined}
          >
            {pairing?.ethereumNames ? (
              <>
                Today it names{" "}
                <AddressName address={pairing.ethereumNames} on="arbitrum" />.
              </>
            ) : (
              "Not done yet."
            )}
          </p>
          {step2Action}
        </>
      ),
      call: (
        <>
          <Call>claim({arbitrum})</Call> on the delegate mapping on Ethereum
        </>
      ),
    });
  const left = rows.filter((r) => !r.done).length;
  // The first row not done is the one to do now; the ones after it wait.
  const firstLeft = rows.findIndex((r) => !r.done);
  const rowState = (i: number): RowState =>
    rows[i].done ? "done" : i === firstLeft ? "now" : "later";
  const nothingToDo =
    arbitrum && ethereum && !pairing
      ? pairingError
        ? null
        : "Checking the chains…"
      : status === "same"
        ? "Nothing to do. On Ethereum this wallet votes with its own voting power."
        : removed
          ? "Nothing to do. On Arbitrum One, this address names no Ethereum address."
          : !ethereum || !arbitrum
            ? mode === "holder"
              ? "Nothing to do yet. Pick a voting wallet above to use this voting power on Ethereum."
              : "Nothing to do yet. Choose both addresses above."
            : "Nothing to do. This pairing is set up.";

  // The pair on screen is still the link's, and something is left to send.
  const showLinked =
    !!linked &&
    !!pair &&
    left > 0 &&
    (["arbitrum", "ethereum"] as const).every(
      (side) =>
        isAddress(linked[side]) &&
        isAddress(pair[side]) &&
        isAddressEqual(linked[side], pair[side])
    );
  const dropLinkedPair = () => {
    clearDraft();
    setDraft(null);
    setLinked(null);
    setUserPair(null);
    setChoosing(null);
    setTyped("");
  };

  return (
    <div className="space-y-4" data-testid="l1-registration">
      <Card variant="glass">
        <CardContent className="space-y-5 pt-6">
          <div className="flex justify-end">
            <AddressFormatToggle />
          </div>
          {showLinked && (
            <div
              data-testid="l1-reg-from-link"
              className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
            >
              <p className="flex gap-2">
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-600"
                  aria-hidden
                />
                <span>
                  This pair came from a link. Before you send anything, check
                  both addresses with whoever sent it.
                </span>
              </p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 pl-6 text-xs">
                <dt className="text-muted-foreground">Arbitrum One</dt>
                <dd>
                  <AddressName address={arbitrum!} on="arbitrum" full />
                </dd>
                <dt className="text-muted-foreground">Ethereum</dt>
                <dd>
                  <AddressName address={ethereum!} on="ethereum" full />
                </dd>
              </dl>
              <div className="pl-6">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="l1-reg-from-link-own"
                  onClick={dropLinkedPair}
                  disabled={!!busy}
                >
                  Use my own pairing instead
                </Button>
              </div>
            </div>
          )}
          {setUpFor()}
          {findSafes()}
          {today && (
            <p
              className={`flex items-start gap-2 rounded-md px-3 py-2 text-sm ${
                today.warn ? "bg-amber-500/10" : "bg-muted/40"
              }`}
              data-testid="l1-reg-today"
            >
              {today.warn ? (
                <AlertTriangle
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-500"
                  aria-hidden
                />
              ) : (
                <span className="flex h-5 items-center">
                  <ChainLogo
                    chain={mode === "holder" ? "arbitrum" : "ethereum"}
                  />
                </span>
              )}
              <span>
                <span className="mr-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Today
                </span>
                {today.text}
              </span>
            </p>
          )}
          {mode === "voter" && ethereumToday && todayFailed && (
            <div className="space-y-2" data-testid="l1-reg-today-error">
              <p className="text-sm text-destructive">
                Couldn&apos;t read whether{" "}
                <AddressName address={ethereumToday.source} on="arbitrum" />{" "}
                names this wallet back on Arbitrum One:{" "}
                {todayPairingError?.message}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refetchTodayPairing()}
              >
                Try again
              </Button>
            </div>
          )}

          <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-[9rem_minmax(0,1fr)]">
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
                      onClick={() => {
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
                      }}
                      disabled={!!busy}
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
                        choosing !== "arbitrum" &&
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
                          disabled={!!busy || picking}
                          explorer={
                            isAddressEqual(o.address, address)
                              ? undefined
                              : { address: o.address, on: "arbitrum" }
                          }
                        >
                          {selected && !isAddressEqual(o.address, address)
                            ? combineSection
                            : null}
                        </Choice>
                      );
                    })}
                    <Choice
                      data-testid="l1-reg-delegate-change"
                      selected={choosing === "arbitrum"}
                      onSelect={() => choose("arbitrum")}
                      chain="arbitrum"
                      label="Another Arbitrum One address…"
                      disabled={!!busy}
                    >
                      {choosing === "arbitrum" && chooser("arbitrum")}
                    </Choice>
                  </ChoiceList>
                  {sources.some((o) =>
                    o.tags.some((t) => t.text === NAMED_THIS_WALLET)
                  ) && (
                    <p
                      className="mt-1.5 text-xs text-muted-foreground"
                      data-testid="l1-reg-named-by-note"
                    >
                      &quot;{NAMED_THIS_WALLET}&quot; proves nothing: any
                      Arbitrum One address can name any Ethereum address. Pick
                      one only if you know who runs it.
                    </p>
                  )}
                  {hiddenNamedBy > 0 && (
                    <button
                      type="button"
                      data-testid="l1-reg-named-by-more"
                      className="mt-1.5 text-xs text-muted-foreground underline"
                      onClick={() => setNamedByShown((n) => n + NAMED_BY_SHOWN)}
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
                    {!arbitrumIsWallet &&
                      (pairing ? !pairing.arbitrumSigns : !!owners?.length) && (
                        <Tag>Safe</Tag>
                      )}
                    {actsForArbitrum && !!arbitrumSigners && (
                      <Tag>{signersText(arbitrumSigners)}</Tag>
                    )}
                    <span className="ml-auto font-semibold">
                      {fmt(votingPower)}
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
                        choosing !== "ethereum" &&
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
                          disabled={!!busy || picking}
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
                      selected={choosing === "ethereum"}
                      onSelect={() => choose("ethereum")}
                      chain="ethereum"
                      label="Another Ethereum address…"
                      disabled={!!busy}
                    >
                      {choosing === "ethereum" && chooser("ethereum")}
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
                      side === "arbitrum"
                        ? "Voting power from"
                        : "Voting wallet"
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
                            {fmt(votingPower)}
                          </span>
                        )}
                        <button
                          type="button"
                          data-testid={`${testId}-change`}
                          className={`${side === "ethereum" ? "ml-auto " : ""}text-xs text-muted-foreground underline`}
                          onClick={() => choose(side)}
                          disabled={!!busy}
                        >
                          Change
                        </button>
                      </div>
                    )}
                  </ChoiceRow>
                );
              })
            )}

            {afterThis && (
              <ChoiceRow label="After this">
                <div data-testid="l1-reg-after">{afterThis}</div>
              </ChoiceRow>
            )}
          </dl>

          {mode === "holder" && arbitrumClaimFailed && (
            <div
              className="space-y-2"
              data-testid="l1-reg-arbitrum-claim-error"
            >
              <p className="text-sm text-destructive">
                Couldn&apos;t read what {A} names on Arbitrum One:{" "}
                {arbitrumClaim.error.message}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void arbitrumClaim.refetch()}
              >
                Try again
              </Button>
            </div>
          )}
          {!pairing && pairingError && (
            <div className="space-y-2" data-testid="l1-reg-pairing-error">
              <p className="text-sm text-destructive">
                Couldn&apos;t read this pairing from the chains:{" "}
                {pairingError.message}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refetchPairing()}
              >
                Try again
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card variant="glass" data-testid="l1-reg-todo">
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-3">
          <CardTitle className="text-base">To do</CardTitle>
          <div className="flex items-center gap-2">
            {rows.length > 0 && (
              <span className="text-xs text-muted-foreground">
                {left === 0 ? "All done" : `${left} left`}
              </span>
            )}
            {badgeStatus && !removed && <StatusBadge status={badgeStatus} />}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {left === 0 && nothingToDo && (
            <p className="flex gap-2 text-sm" data-testid="l1-reg-nothing">
              {pairing && (
                <Check
                  className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500"
                  aria-hidden
                />
              )}
              {nothingToDo}
            </p>
          )}
          {rows.length > 0 && (
            <>
              <ol
                className="divide-y divide-border/60"
                data-testid="l1-reg-steps"
              >
                {rows.map((r, i) => (
                  <ToDoRow
                    key={r.key}
                    n={rows.slice(0, i + 1).filter((x) => !x.done).length}
                    chain={r.chain}
                    state={rowState(i)}
                    title={r.title}
                    testId={r.testId}
                    optional={r.optional ? <Tag>Optional</Tag> : undefined}
                  >
                    {r.body}
                  </ToDoRow>
                ))}
              </ol>
              {left > 0 && (
                <details
                  className="group text-xs"
                  data-testid="l1-reg-tx-details"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      className="h-3.5 w-3.5 transition-transform group-open:rotate-90"
                      aria-hidden
                    />
                    Transaction details
                  </summary>
                  <ul className="mt-2 space-y-1 pl-5">
                    {rows
                      .filter((r) => !r.done)
                      .map((r) => (
                        <li key={r.key}>{r.call}</li>
                      ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <details className="group text-sm" data-testid="l1-reg-how">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight
            className="h-4 w-4 transition-transform group-open:rotate-90"
            aria-hidden
          />
          How this works
        </summary>
        <ul className="mt-2 list-disc space-y-1.5 pl-9 text-muted-foreground">
          <li>
            On Ethereum a wallet votes with one Arbitrum One address&apos;s
            voting power. Voting power is ARB delegated to that address, by its
            holder or by others.
          </li>
          <li>
            Pairing takes two steps: on Arbitrum One the address with the voting
            power names the Ethereum wallet, and on Ethereum that wallet names
            it back.
          </li>
          <li>
            A proposal on Ethereum counts voting power at an Arbitrum One block
            from about {ARBITRUM_CONFIRMATION_DAYS} days before its snapshot, so
            a change counts after about {ARBITRUM_CONFIRMATION_DAYS} days.
            Proposals already open keep what they started with.
          </li>
          <li>
            To undo a delegation, delegate back to yourself on Arbitrum One. To
            change what you vote with, pick another source here.
          </li>
          <li>
            It doesn&apos;t matter which network your wallet is on now. Each
            step switches it when needed.
          </li>
        </ul>
      </details>
    </div>
  );
}

/** One contract call, as listed under "Transaction details". */
function Call({ children }: { children: ReactNode }) {
  return <code className="break-all text-[11px]">{children}</code>;
}

/** What the connected wallet votes with on Ethereum now, in one line. */
function EthereumTodayText({
  today,
  signing,
  failed,
  alsoVotes,
}: {
  today: EthereumToday;
  /** The source is an EOA that names nobody: it signs for this wallet on each proposal. */
  signing: boolean;
  /** Whether the source names this wallet back couldn't be read. */
  failed: boolean;
  /** The Ethereum address the wallet names on Arbitrum One, if another: it can vote too. */
  alsoVotes: Address | null;
}) {
  const amount = (
    <span className="font-medium">
      {today.votes === undefined
        ? "…"
        : `${formatVotingPower(today.votes)} ARB`}
    </span>
  );
  if (today.own)
    return alsoVotes ? (
      <>
        This wallet votes on Ethereum with its own voting power: {amount},
        signing for each proposal. On Arbitrum One it still names{" "}
        <AddressName address={alsoVotes} on="ethereum" />, which can vote with
        this voting power too. On each proposal, whichever of the two votes
        first uses it.
      </>
    ) : (
      <>This wallet votes on Ethereum with its own voting power: {amount}.</>
    );
  const X = <AddressName address={today.source} on="arbitrum" />;
  // Not known yet whether the source counts: no claim either way.
  if (today.counts === undefined)
    return (
      <>
        This wallet names {X} on Ethereum.
        {!failed && <> Checking whether {X} names it back on Arbitrum One…</>}
      </>
    );
  if (today.counts === false)
    return (
      <>
        This wallet names {X} on Ethereum, but {X} doesn&apos;t name it back on
        Arbitrum One, so its votes on Ethereum don&apos;t count on new
        proposals.
      </>
    );
  if (signing)
    return (
      <>
        This wallet votes on Ethereum with {X}&apos;s voting power: {amount},
        but only on proposals {X} signs for. Send {X} each proposal&apos;s
        signing link from the vote panel. Once {X} names this wallet on Arbitrum
        One, no signature is needed.
      </>
    );
  return (
    <>
      This wallet votes on Ethereum with {X}&apos;s voting power: {amount}.
    </>
  );
}

type Side = "arbitrum" | "ethereum";

const STATUS_COPY: Record<PairingStatus, { label: string; className: string }> =
  {
    same: {
      label: "Same address, nothing to do",
      className: "border-border bg-muted/40 text-muted-foreground",
    },
    paired: {
      label: "Paired",
      className:
        "border-green-600/40 bg-green-600/15 text-green-700 dark:text-green-300",
    },
    signing: {
      label: "Signs per proposal",
      className: "border-border bg-muted/40 text-foreground",
    },
    half: {
      label: "Half done",
      className:
        "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300",
    },
    broken: {
      label: "Broken",
      className:
        "border-destructive/40 bg-destructive/15 text-destructive dark:text-red-300",
    },
  };

function StatusBadge({ status }: { status: PairingStatus }) {
  const copy = STATUS_COPY[status];
  return (
    <Badge
      variant="outline"
      className={copy.className}
      data-testid="l1-reg-status"
      data-status={status}
    >
      {copy.label}
    </Badge>
  );
}

function Notice({
  testId,
  children,
}: {
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <p
      data-testid={testId}
      className="flex gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
      <span>{children}</span>
    </p>
  );
}

function SwitchWallet({
  testId,
  text,
  onSwitch,
}: {
  testId: string;
  text: React.ReactNode;
  onSwitch: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3" data-testid={testId}>
      <p className="flex-1 text-sm text-muted-foreground">{text}</p>
      <Button variant="outline" onClick={onSwitch}>
        <Wallet className="mr-2 h-4 w-4" />
        Switch wallet
      </Button>
    </div>
  );
}
