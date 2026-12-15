"use client";

import { useAppKit } from "@reown/appkit/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Clock, Link2, Wallet } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  type Address,
  getAddress,
  isAddress,
  isAddressEqual,
  parseAbi,
  zeroAddress,
} from "viem";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";

import {
  AddressName,
  addressExplorerHref,
} from "@/components/l1-voting/registration/AddressName";
import { SafeHandoff } from "@/components/l1-voting/registration/SafeHandoff";
import {
  HowEthereumReads,
  WhyStepTwoIsOptional,
} from "@/components/l1-voting/registration/StepInfo";
import { TxButton, useTxActions } from "@/components/l1-voting/registration/tx";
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
import { l1VotingChainId, l2ChainId } from "@/config/chains";
import { STORAGE_KEYS } from "@/config/storage-keys";
import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { L2StateMirrorAbi } from "@/data/abis/L2StateMirrorAbi";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import { useL1Pairing } from "@/hooks/use-l1-pairing";
import { useL1VotingDeployment } from "@/hooks/use-l1-voting-trust";
import { useSiwe } from "@/hooks/use-siwe";
import { formatVotingPower, shortenAddress } from "@/lib/format-utils";
import { l1VotingApi } from "@/lib/l1-voting/api";
import { signsWithOwnKey } from "@/lib/l1-voting/later-vote";
import type { PairingStatus } from "@/lib/l1-voting/pairing";
import { SAFE_ABI, SAFE_WALLET, safeAppHref } from "@/lib/l1-voting/safe";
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

type Pair = { arbitrum: string; ethereum: string };

const asAddress = (value: string | null | undefined): Address | null =>
  value && isAddress(value) ? getAddress(value) : null;
const nonZero = (value: Address | undefined | null): Address | null =>
  value && value !== zeroAddress ? getAddress(value) : null;

// The pair being set up survives a wallet switch: pairing always needs both wallets.
function loadDraft(): Pair | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.L1_PAIRING_DRAFT);
    const parsed = raw ? (JSON.parse(raw) as Partial<Pair>) : null;
    // Each side is empty (still to fill in) or an address; anything else is a stale or edited
    // entry, and the page falls back to the wallet's own pair.
    const side = (value: unknown) =>
      typeof value === "string" && (value === "" || isAddress(value));
    return parsed && side(parsed.arbitrum) && side(parsed.ethereum)
      ? { arbitrum: parsed.arbitrum!, ethereum: parsed.ethereum! }
      : null;
  } catch {
    return null;
  }
}
function saveDraft(pair: Pair) {
  try {
    sessionStorage.setItem(STORAGE_KEYS.L1_PAIRING_DRAFT, JSON.stringify(pair));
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
            holds your votes (for a Safe, the Safe itself through {SAFE_WALLET}
            ), or the Ethereum address you vote from.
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
  const [draft, setDraft] = useState<Pair | null>(() =>
    linkPair ? null : loadDraft()
  );
  const draftArbitrum = asAddress(draft?.arbitrum);
  const draftHasWallet =
    !!draft &&
    [draft.arbitrum, draft.ethereum].some(
      (side) => isAddress(side) && isAddressEqual(side, address)
    );
  // Safes this wallet may own: the session's, the one acted as, and the saved pair's. Each is
  // offered under "Whose votes?" only once Arbitrum One confirms this wallet is an owner.
  const safeCandidates = useMemo(() => {
    const out: Address[] = [];
    for (const value of [
      ...(session?.safes ?? []),
      actingAs,
      draft?.arbitrum,
    ]) {
      const safe = asAddress(value);
      if (!safe || isAddressEqual(safe, address)) continue;
      if (!out.some((a) => isAddressEqual(a, safe))) out.push(safe);
    }
    return out;
  }, [session?.safes, actingAs, draft?.arbitrum, address]);
  const ownedSafes = useQuery({
    queryKey: ["l1-voting", "owned-safes", address, safeCandidates],
    queryFn: async () => {
      const owned: Address[] = [];
      for (const safe of safeCandidates) {
        try {
          if (signsWithOwnKey(await l2!.getCode({ address: safe }))) continue;
          const value = await l2!.readContract({
            address: safe,
            abi: SAFE_ABI,
            functionName: "getOwners",
          });
          if (
            Array.isArray(value) &&
            value.some((o) => isAddress(o) && isAddressEqual(o, address))
          )
            owned.push(safe);
        } catch {
          // A Safe that can't be read isn't offered.
        }
      }
      return owned;
    },
    enabled: !!l2 && safeCandidates.length > 0,
    retry: false,
  });
  const safes = useMemo(() => ownedSafes.data ?? [], [ownedSafes.data]);
  const [changing, setChanging] = useState(false);
  const [confirmChange, setConfirmChange] = useState(false);
  // The side being chosen, and what's typed for it. The pair changes only on Continue.
  const [choosing, setChoosing] = useState<Side | null>(null);
  const [typed, setTyped] = useState("");
  // Step 1 replacing the Arbitrum address's current claim waits for a confirm, per pair.
  const [replaceConfirmedFor, setReplaceConfirmedFor] = useState<string | null>(
    null
  );

  // A link's pair moves into the session, and the link's query goes, so a later wallet switch
  // restores the pair as edited rather than as linked. Saved once per mount: the URL change re-runs
  // the effect below, and a pair already paired has cleared the draft by then.
  useEffect(() => {
    if (linkPair) saveDraft(linkPair);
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
    if (namedBy.length > 0) return { arbitrum: "", ethereum: address };
    return { arbitrum: address, ethereum: address };
  }, [
    settled,
    ownEthereumSide.isError,
    ownArbitrumSide.isError,
    ownEthereumSide.data,
    ownArbitrumSide.data,
    ownArbitrumCode.isError,
    ownArbitrumCode.data,
    namedBy.length,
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
  const pair =
    userPair ??
    (picked !== undefined
      ? forSafe
        ? safePair
        : defaultPair
      : (restored ?? (forSafe ? safePair : defaultPair)));
  const pinned = userPair !== null || restored !== null;

  const edit = (next: Pair) => {
    setUserPair(next);
    saveDraft(next);
  };
  const startOver = () => {
    clearDraft();
    setDraft(null);
    setUserPair(null);
    setPicked(address);
    setChanging(false);
    setConfirmChange(false);
    setChoosing(null);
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
    setPicked(option);
    setChanging(false);
    setConfirmChange(false);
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

  // Once the pair on screen is paired, the change (whichever step finished it) is over: the page
  // goes back to read-only, and the draft that carried the pair across wallets is done with. The
  // pair stays on screen; the next wallet opens on its own claims.
  const pairedNow = pairing?.status === "paired";
  const [wasPaired, setWasPaired] = useState(pairedNow);
  if (pairedNow !== wasPaired) {
    setWasPaired(pairedNow);
    if (pairedNow) setChanging(false);
  }
  useEffect(() => {
    if (pairedNow) clearDraft();
  }, [pairedNow]);

  // Display only: when the Arbitrum One side becomes visible on Ethereum, and whether it was
  // removed. Everything the page acts on comes from the chains.
  const { data: indexed, refetch: refetchIndexed } = useQuery({
    queryKey: ["l1-voting", "registration", arbitrum],
    queryFn: () => l1VotingApi.registration(arbitrum!),
    enabled: !!arbitrum,
    refetchInterval: 10_000,
    retry: false,
  });

  // The Arbitrum One side's owners if it's a Safe (none for an EOA): an owner acts for it.
  const { data: owners, isLoading: ownersLoading } = useQuery({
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

  const { data: token } = useQuery({
    queryKey: ["l1-voting", "l2-token", deployment.stateMirror],
    queryFn: () =>
      l1!.readContract({
        address: deployment.stateMirror,
        abi: L2StateMirrorAbi,
        functionName: "l2TokenAddress",
      }) as Promise<Address>,
    enabled: !!l1,
    staleTime: Infinity,
  });
  const { data: votingPower } = useQuery({
    queryKey: ["l1-voting", "votes-now", token, arbitrum],
    queryFn: () =>
      l2!.readContract({
        address: token!,
        abi: GET_VOTES_ABI,
        functionName: "getVotes",
        args: [arbitrum!],
      }),
    enabled: !!l2 && !!token && !!arbitrum,
  });
  // The wallet's own voting power, and each owned Safe's, for "Whose votes?" and the step 2 note.
  const { data: ownVotes } = useQuery({
    queryKey: ["l1-voting", "votes-now", token, address],
    queryFn: () =>
      l2!.readContract({
        address: token!,
        abi: GET_VOTES_ABI,
        functionName: "getVotes",
        args: [address],
      }),
    enabled: !!l2 && !!token,
  });
  const { data: safeVotes } = useQuery({
    queryKey: ["l1-voting", "votes-now-safes", token, safes],
    queryFn: () =>
      Promise.all(
        safes.map((safe) =>
          l2!.readContract({
            address: token!,
            abi: GET_VOTES_ABI,
            functionName: "getVotes",
            args: [safe],
          })
        )
      ),
    enabled: !!l2 && !!token && safes.length > 0,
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
        if (receipt.status !== "success")
          throw new Error("Transaction failed on chain");
        setChanging(false);
        toast.success("Named on Ethereum");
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
  const lockedPaired = status === "paired" && !changing;
  const isOwner = !!owners && owners.some((o) => isAddressEqual(o, address));
  // Which side the connected wallet is. Its side is fixed; only the other side can be chosen.
  // An owner of the Arbitrum One Safe (or signed in acting as it) acts for that side, and picks
  // the Ethereum address.
  const arbitrumIsWallet = !!arbitrum && isAddressEqual(arbitrum, address);
  const ethereumIsWallet = !!ethereum && isAddressEqual(ethereum, address);
  const actsForArbitrum =
    !!arbitrum &&
    !arbitrumIsWallet &&
    (isOwner ||
      (!!asAddress(actingAs) &&
        isAddressEqual(asAddress(actingAs)!, arbitrum)));
  const sameWallet = arbitrumIsWallet && ethereumIsWallet;
  const canChoose: Record<Side, boolean> = {
    arbitrum:
      !lockedPaired && !sameWallet && !arbitrumIsWallet && !actsForArbitrum,
    ethereum:
      !lockedPaired && !sameWallet && (!ethereumIsWallet || actsForArbitrum),
  };
  // An empty side that can be chosen opens its input straight away.
  const inputOpen = (side: Side) =>
    canChoose[side] && (choosing === side || pair[side] === "");
  const showSteps = !!pairing && !!arbitrum && !!ethereum && status !== "same";
  // Step 1 overwrites (or, naming the zero address, removes) whatever the Arbitrum address names
  // today. That pairing stops counting on new proposals and takes about 7 days to restore, so it
  // is spelled out in full and confirmed first, like changing a paired pairing.
  const arbitrumNamesNow = pairing?.arbitrumNames ?? null;
  const replacesArbitrumSide =
    !!arbitrumNamesNow &&
    !!ethereum &&
    !isAddressEqual(arbitrumNamesNow, ethereum);
  const pairKey = `${arbitrum}-${ethereum}`;
  const step1Ready = !replacesArbitrumSide || replaceConfirmedFor === pairKey;
  const suggestions =
    inputOpen("arbitrum") && ethereumIsWallet
      ? namedBy.filter((a) => !arbitrum || !isAddressEqual(a, arbitrum))
      : [];
  const revoked = !arbitrumNamesNow && !!indexed?.l2Claim?.revoked;
  const visibleBy =
    l2ChainId() === ARBITRUM_CHAIN_ID && indexed?.l2Claim?.timestamp
      ? new Date(
          (indexed.l2Claim.timestamp + ARBITRUM_CONFIRMATION_DAYS * 86_400) *
            1000
        ).toLocaleDateString()
      : null;
  const E = ethereum ? <AddressName address={ethereum} on="ethereum" /> : null;
  const A = arbitrum ? <AddressName address={arbitrum} on="arbitrum" /> : null;

  const sideTags = (side: Side): string[] => {
    const tags: string[] = [];
    if (side === "arbitrum") {
      if (pairing ? !pairing.arbitrumSigns : !!owners?.length)
        tags.push("Safe");
      if (actsForArbitrum) tags.push("You own this Safe");
    }
    return tags;
  };

  const chooser = (side: Side) => {
    const value = typed.trim();
    const invalid = value !== "" && !isAddress(value);
    const submit = () => {
      if (!isAddress(value)) return;
      edit({ ...pair, [side]: getAddress(value) });
      setChoosing(null);
      setTyped("");
    };
    const testId = side === "arbitrum" ? "l1-reg-delegate" : "l1-reg-l1-voter";
    return (
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="flex flex-wrap gap-2">
          <Input
            aria-label={
              side === "arbitrum"
                ? "Arbitrum One address that holds the votes"
                : "Ethereum address that casts the votes"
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
          {pair[side] !== "" && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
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

  const sideRow = (side: Side) => {
    const value = side === "arbitrum" ? arbitrum : ethereum;
    const testId = side === "arbitrum" ? "l1-reg-delegate" : "l1-reg-l1-voter";
    const tags = sideTags(side);
    return (
      <div className="space-y-2 py-3 first:pt-0 last:pb-0">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {side === "arbitrum"
              ? "Arbitrum One · holds the votes"
              : "Ethereum · casts the votes"}
          </p>
          {side === "arbitrum" && arbitrum && votingPower !== undefined && (
            <p className="text-xs text-muted-foreground">
              Voting power now{" "}
              <span className="font-medium text-foreground">
                {formatVotingPower(votingPower)} ARB
              </span>
            </p>
          )}
        </div>
        {inputOpen(side) ? (
          chooser(side)
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p
              className="text-sm"
              data-testid={testId}
              data-value={value ?? undefined}
            >
              {value ? (
                value === zeroAddress ? (
                  "None (removes it)"
                ) : (
                  <AddressName address={value} on={side} />
                )
              ) : (
                <span className="text-muted-foreground">Not chosen yet</span>
              )}
            </p>
            {tags.length > 0 && (
              <span className="text-xs text-muted-foreground">
                {tags.join(" · ")}
              </span>
            )}
            {canChoose[side] && (
              <button
                type="button"
                data-testid={`${testId}-change`}
                className="text-xs text-muted-foreground underline"
                onClick={() => choose(side)}
                disabled={!!busy}
              >
                Change
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  // A wallet that owns a Safe picks whose Arbitrum One votes this pairing is for: its own, or a
  // Safe's. The wallet's own option covers every pair whose Arbitrum One side isn't one of them.
  const whoseVotes = () => {
    if (safes.length === 0) return null;
    const viewing =
      (arbitrum && safes.find((safe) => isAddressEqual(safe, arbitrum))) ||
      address;
    const options = [
      { address, label: "Connected wallet", votes: ownVotes },
      ...safes.map((safe, i) => ({
        address: safe,
        label: "Safe · you own it",
        votes: safeVotes?.[i],
      })),
    ];
    return (
      <div className="space-y-2" data-testid="l1-reg-whose">
        <p
          className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
          id="l1-reg-whose-label"
        >
          Whose votes?
        </p>
        <div
          role="radiogroup"
          aria-labelledby="l1-reg-whose-label"
          className="grid gap-2 sm:grid-cols-2"
        >
          {options.map((option) => {
            const selected = isAddressEqual(option.address, viewing);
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
                className={`flex items-center justify-between gap-3 rounded-md border p-3 text-left text-sm transition-colors ${
                  selected
                    ? "border-primary/60 bg-primary/10"
                    : "border-border/50 hover:bg-muted/30"
                }`}
              >
                <span className="min-w-0">
                  <span className="block font-medium">{option.label}</span>
                  <span
                    className="block font-mono text-xs text-muted-foreground"
                    title={option.address}
                  >
                    {shortenAddress(option.address)}
                  </span>
                </span>
                {option.votes !== undefined && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {formatVotingPower(option.votes)}
                    </span>{" "}
                    ARB
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  const stepState = (done: boolean, ready: boolean): StepState =>
    done ? "done" : ready ? "now" : "later";

  return (
    <div className="space-y-4" data-testid="l1-registration">
      <Card variant="glass">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <Link2 className="h-4 w-4 text-muted-foreground" />
              Pairing
            </CardTitle>
            {status && <StatusBadge status={status} />}
          </div>
          {status && status !== "half" && E && A && (
            <CardDescription data-testid="l1-reg-status-detail">
              {status === "same" ? (
                <>
                  {A} votes from itself on both chains, so there&apos;s nothing
                  to set up. The vote panel handles it when you vote.
                </>
              ) : status === "paired" ? (
                <>
                  Votes from {E} count with {A}&apos;s voting power.
                </>
              ) : status === "signing" ? (
                <>
                  {E} votes with {A}&apos;s votes, but {A} hasn&apos;t named it
                  on Arbitrum One, so {A} signs for {E} on each proposal ({E}{" "}
                  sends it the proposal&apos;s signing link from the vote
                  panel). Do step 1 on Arbitrum One to stop needing that.
                </>
              ) : (
                <>
                  On Ethereum {E} names {A}, but on Arbitrum One {A}{" "}
                  {arbitrumNamesNow ? (
                    <>
                      names{" "}
                      <AddressName address={arbitrumNamesNow} on="ethereum" />
                    </>
                  ) : (
                    "names nobody"
                  )}
                  . Votes from {E} won&apos;t count on new proposals until both
                  steps are done again.
                </>
              )}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          {whoseVotes()}
          <div className="divide-y divide-border/50 rounded-md border border-border/50 bg-muted/20 px-3 py-3">
            {sideRow("arbitrum")}
            {sideRow("ethereum")}
          </div>

          {suggestions.length > 0 && (
            <ul className="space-y-2" data-testid="l1-reg-suggested">
              {suggestions.map((a) => (
                <li
                  key={a}
                  className="flex flex-wrap items-center gap-3 rounded-md border border-border/50 bg-muted/30 px-3 py-2 text-sm"
                >
                  <span className="flex-1">
                    On Arbitrum One, <AddressName address={a} on="arbitrum" />{" "}
                    named this wallet as its Ethereum address.
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="l1-reg-use-suggested"
                    data-arbitrum={a}
                    onClick={() => {
                      edit({ ...pair, arbitrum: a });
                      setChoosing(null);
                      setTyped("");
                    }}
                  >
                    Pair with it
                  </Button>
                </li>
              ))}
            </ul>
          )}

          {sameWallet && !lockedPaired && (
            <div className="space-y-2" data-testid="l1-reg-same-options">
              <p className="text-sm text-muted-foreground">
                Voting with other addresses?
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="l1-reg-votes-elsewhere"
                  onClick={() =>
                    choose("arbitrum", { arbitrum: "", ethereum: address })
                  }
                >
                  Use the connected wallet on Ethereum to gain a different
                  Arbitrum One address&apos;s voting power (like a Safe)
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="l1-reg-vote-elsewhere"
                  onClick={() =>
                    choose("ethereum", { arbitrum: address, ethereum: "" })
                  }
                >
                  Register a different address on Ethereum to gain the connected
                  wallet&apos;s voting power
                </Button>
              </div>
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

          {showSteps && (
            <ol className="space-y-3" data-testid="l1-reg-steps">
              <Step
                n={1}
                testId="l1-reg-step-arbitrum"
                state={stepState(pairing.arbitrumSideOk, true)}
                title={
                  ethereum === zeroAddress ? (
                    <>
                      On Arbitrum One, {A} removes the Ethereum address it names
                    </>
                  ) : (
                    <>
                      On Arbitrum One, {A} names {E} as its Ethereum address
                    </>
                  )
                }
              >
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="l1-reg-l2-claim"
                  data-names={arbitrumNamesNow ?? undefined}
                >
                  {pairing.arbitrumSideOk ? (
                    "Done."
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
                {pairing.arbitrumSideOk && arbitrumNamesNow && (
                  <p className="text-xs text-muted-foreground">
                    Confirmed on Ethereum <HowEthereumReads />:{" "}
                    <span data-testid="l1-reg-provable">
                      {indexed?.l2ClaimProvable
                        ? "Yes. Ethereum can read this step now."
                        : indexed?.l2ClaimProvable === false
                          ? `Not yet. Ethereum can read this step about ${ARBITRUM_CONFIRMATION_DAYS} days after it's made${visibleBy ? `, around ${visibleBy}` : ""} (up to ${ARBITRUM_CONFIRMATION_WORST_DAYS} days if confirmation is delayed).`
                          : "Unknown"}
                    </span>
                  </p>
                )}
                {!pairing.arbitrumSideOk && (
                  <>
                    <div
                      className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
                      data-testid="l1-reg-step1-wait"
                    >
                      <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                      <div className="space-y-1">
                        <p className="font-medium">
                          Takes about {ARBITRUM_CONFIRMATION_DAYS} days to count
                          on Ethereum <HowEthereumReads />
                        </p>
                        <p className="text-muted-foreground">
                          Ethereum can use this step about{" "}
                          {ARBITRUM_CONFIRMATION_DAYS} days after the
                          transaction on Arbitrum One (up to{" "}
                          {ARBITRUM_CONFIRMATION_WORST_DAYS} if confirmation is
                          delayed). Until then, votes from {E} can&apos;t use{" "}
                          {A}&apos;s voting power. For a proposal that&apos;s
                          already up, do this within {PAIRING_WINDOW_DAYS} days
                          of its creation, or it won&apos;t count for that
                          proposal.
                        </p>
                      </div>
                    </div>
                    {replacesArbitrumSide && (
                      <div className="space-y-2">
                        <Notice testId="l1-reg-arbitrum-replaces">
                          On Arbitrum One, {A} names{" "}
                          <a
                            href={addressExplorerHref(
                              arbitrumNamesNow!,
                              "ethereum"
                            )}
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
                                href={addressExplorerHref(
                                  ethereum!,
                                  "ethereum"
                                )}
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
                          <AddressName
                            address={arbitrumNamesNow!}
                            on="ethereum"
                          />{" "}
                          stop counting on new proposals, and switching back
                          takes about {ARBITRUM_CONFIRMATION_DAYS} days.
                        </Notice>
                        {!step1Ready && (
                          <Button
                            size="sm"
                            variant="outline"
                            data-testid="l1-reg-arbitrum-replace-confirm"
                            onClick={() => setReplaceConfirmedFor(pairKey)}
                          >
                            {ethereum === zeroAddress
                              ? "Remove it"
                              : "Replace it"}
                          </Button>
                        )}
                      </div>
                    )}
                    {arbitrumIsWallet ? (
                      <TxButton
                        data-testid="l1-reg-l2-submit"
                        state={states["name-ethereum"]}
                        idle={
                          ethereum === zeroAddress
                            ? "Remove your Ethereum address"
                            : `Name ${linkPair ? ethereum : shortenAddress(ethereum!)} as your Ethereum address`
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
                        {A} is a contract this page can&apos;t drive. Have it
                        call{" "}
                        <code className="text-xs">
                          DelegateMapping.claim({shortenAddress(ethereum!)})
                        </code>{" "}
                        on Arbitrum One.
                      </p>
                    )}
                  </>
                )}
              </Step>

              <Step
                n={2}
                testId="l1-reg-step-ethereum"
                state={stepState(
                  pairing.ethereumSideOk,
                  pairing.arbitrumSideOk && ethereum !== zeroAddress
                )}
                title={
                  ethereum === zeroAddress ? (
                    <>On Ethereum, the voting address names {A}</>
                  ) : (
                    <>
                      On Ethereum, {E} names {A} as its Arbitrum One address
                    </>
                  )
                }
              >
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="l1-reg-l1-claim"
                  data-names={pairing.ethereumNames ?? undefined}
                >
                  {pairing.ethereumSideOk ? (
                    <>
                      Done.
                      <span data-testid="l1-reg-l1-done" className="sr-only">
                        Done
                      </span>
                    </>
                  ) : pairing.ethereumNames ? (
                    <>
                      Today it names{" "}
                      <AddressName
                        address={pairing.ethereumNames}
                        on="arbitrum"
                      />
                      .
                    </>
                  ) : (
                    "Not done yet."
                  )}
                </p>
                {!pairing.ethereumSideOk &&
                  ethereumIsWallet &&
                  !arbitrumIsWallet &&
                  !!ownVotes && (
                    <Notice testId="l1-reg-own-votes">
                      {E} has {formatVotingPower(ownVotes)} ARB of voting power
                      of its own on Arbitrum One. On Ethereum an address votes
                      with one Arbitrum One address&apos;s votes, so once it
                      names {A} there, it votes with {A}&apos;s votes instead of
                      its own.
                    </Notice>
                  )}
                {!pairing.ethereumSideOk && ethereum !== zeroAddress && (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid="l1-reg-step2-optional"
                  >
                    Optional: the vote panel does this step for you when {E}{" "}
                    first votes, as one more Ethereum transaction.{" "}
                    <WhyStepTwoIsOptional />
                  </p>
                )}
                {!pairing.ethereumSideOk &&
                  (ethereum === zeroAddress ? null : !pairing.arbitrumSideOk ? (
                    <p
                      className="text-sm text-muted-foreground"
                      data-testid="l1-reg-step2-waits"
                    >
                      Available after step 1.
                    </p>
                  ) : ethereumIsWallet ? (
                    <>
                      {pairing.ethereumNames && (
                        <Notice testId="l1-reg-replaces">
                          This replaces your current pairing with{" "}
                          <AddressName
                            address={pairing.ethereumNames}
                            on="arbitrum"
                          />
                          . Votes on new proposals will use {A}&apos;s voting
                          power instead.
                        </Notice>
                      )}
                      <TxButton
                        data-testid="l1-reg-l1-submit"
                        state={states["name-arbitrum"]}
                        idle={`Name ${shortenAddress(arbitrum!)} as your Arbitrum One address`}
                        note={
                          ensureL1.isWrongNetwork
                            ? "Ethereum transaction. Your wallet switches to Ethereum first."
                            : "Ethereum transaction"
                        }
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
                  ))}
              </Step>
            </ol>
          )}

          {lockedPaired && (
            <div className="space-y-2">
              {confirmChange ? (
                <div
                  className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2"
                  data-testid="l1-reg-change-warning"
                >
                  <p className="text-sm">
                    Changing moves your votes on new proposals to the new
                    pairing. Proposals already open keep the old one.
                  </p>
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      data-testid="l1-reg-change-confirm"
                      onClick={() => {
                        setChanging(true);
                        setConfirmChange(false);
                      }}
                    >
                      Change pairing
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setConfirmChange(false)}
                    >
                      Keep it
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="l1-reg-change"
                  onClick={() => setConfirmChange(true)}
                >
                  Change pairing
                </Button>
              )}
            </div>
          )}

          {pinned && (
            <button
              type="button"
              data-testid="l1-reg-start-over"
              className="text-xs text-muted-foreground underline"
              onClick={startOver}
            >
              Clear this pair and show this wallet&apos;s own pairing
            </button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

type Side = "arbitrum" | "ethereum";
type StepState = "done" | "now" | "later";

function Step({
  n,
  testId,
  state,
  title,
  children,
}: {
  n: number;
  testId: string;
  state: StepState;
  title: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <li
      data-testid={testId}
      data-state={state}
      className={`flex gap-3 rounded-md border px-3 py-3 ${state === "now" ? "border-primary/40 bg-primary/5" : "border-border/50"}`}
    >
      <span
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-medium ${state === "done" ? "bg-green-600/15 text-green-700 dark:text-green-400" : state === "now" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}
        aria-label={state === "done" ? "Done" : undefined}
      >
        {state === "done" ? <Check className="h-3.5 w-3.5" /> : n}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <p
          className={`text-sm font-medium ${state === "later" ? "text-muted-foreground" : ""}`}
        >
          {title}
        </p>
        {children}
      </div>
    </li>
  );
}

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
