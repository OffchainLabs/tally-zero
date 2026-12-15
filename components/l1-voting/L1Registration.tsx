"use client";

import { useAppKit } from "@reown/appkit/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Landmark,
  Link2,
  Vote,
  Wallet,
} from "lucide-react";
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

import { AddressName } from "@/components/l1-voting/registration/AddressName";
import { SafeHandoff } from "@/components/l1-voting/registration/SafeHandoff";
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
import { KeyValueRow } from "@/components/ui/KeyValueRow";
import { Label } from "@/components/ui/Label";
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
import { type DelegateRegistration, l1VotingApi } from "@/lib/l1-voting/api";
import { signsWithOwnKey } from "@/lib/l1-voting/later-vote";
import type { Pairing, PairingStatus } from "@/lib/l1-voting/pairing";
import { SAFE_ABI, SAFE_WALLET, safeAppHref } from "@/lib/l1-voting/safe";
import { waitForSentTx } from "@/lib/l1-voting/sent-tx";
import {
  DEPLOYMENT_CHECK_FAILED,
  DeploymentCheckError,
  type PinnedDeployment,
} from "@/lib/l1-voting/trust";

const GET_VOTES_ABI = parseAbi([
  "function getVotes(address account) view returns (uint256)",
]);
/** Arbitrum One assertions confirm about a week after they're posted. */
const CONFIRMATION_DAYS = 7;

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
  const { actingAs } = useSiwe();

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
  const [userPair, setUserPair] = useState<Pair | null>(
    () => linkPair ?? loadDraft()
  );
  const [changing, setChanging] = useState(false);
  const [confirmChange, setConfirmChange] = useState(false);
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
    const safe = asAddress(actingAs);
    if (safe && !isAddressEqual(safe, address))
      return { arbitrum: safe, ethereum: address };
    if (namedBy.length > 0) return { arbitrum: "", ethereum: address };
    return { arbitrum: address, ethereum: address };
  }, [
    settled,
    ownEthereumSide.isError,
    ownArbitrumSide.isError,
    ownEthereumSide.data,
    ownArbitrumSide.data,
    actingAs,
    namedBy.length,
    address,
  ]);
  const pair = userPair ?? defaultPair;
  const pinned = userPair !== null;

  const edit = (next: Pair) => {
    setUserPair(next);
    saveDraft(next);
  };
  const startOver = () => {
    clearDraft();
    setUserPair(null);
    setChanging(false);
    setConfirmChange(false);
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

  const { data: owners, isLoading: ownersLoading } = useQuery({
    queryKey: ["l1-voting", "safe-owners", arbitrum],
    queryFn: async () => {
      const value = await l2!.readContract({
        address: arbitrum!,
        abi: SAFE_ABI,
        functionName: "getOwners",
      });
      return Array.isArray(value) ? (value as Address[]) : [];
    },
    enabled: !!l2 && !!arbitrum && pairing?.arbitrumSigns === false,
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
  const editable = !(status === "paired" && !changing);
  const showSteps =
    !!pairing && !!arbitrum && !!ethereum && status !== "same" && editable;
  // Step 1 overwrites (or, naming the zero address, removes) whatever the Arbitrum address names
  // today. That pairing stops counting on new proposals and takes about a week to restore, so it
  // is spelled out in full and confirmed first, like changing a paired pairing.
  const arbitrumNamesNow = pairing?.arbitrumNames ?? null;
  const replacesArbitrumSide =
    !!arbitrumNamesNow &&
    !!ethereum &&
    !isAddressEqual(arbitrumNamesNow, ethereum);
  const pairKey = `${arbitrum}-${ethereum}`;
  const step1Ready = !replacesArbitrumSide || replaceConfirmedFor === pairKey;
  const suggestions =
    ethereum && isAddressEqual(ethereum, address) && status !== "paired"
      ? namedBy.filter((a) => !arbitrum || !isAddressEqual(a, arbitrum))
      : [];

  return (
    <div className="space-y-4" data-testid="l1-registration">
      <Card variant="glass">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <Link2 className="h-4 w-4 text-muted-foreground" />
              Your pairing
            </CardTitle>
            {status && <StatusBadge status={status} />}
          </div>
          <CardDescription>
            Your Arbitrum One address holds your votes. Your Ethereum address
            casts them on L1 proposals. Each has to name the other.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <AddressField
              id="l1-reg-arbitrum"
              testId="l1-reg-delegate"
              label="Arbitrum One address (holds the votes)"
              value={pair.arbitrum}
              connected={address}
              editable={editable}
              onChange={(arbitrumInput) =>
                edit({ ...pair, arbitrum: arbitrumInput })
              }
              tag={
                pairing && arbitrum && !pairing.arbitrumSigns ? "Safe" : null
              }
              extra={
                arbitrum && votingPower !== undefined ? (
                  <KeyValueRow
                    label="Voting power now"
                    value={`${formatVotingPower(votingPower)} ARB`}
                  />
                ) : null
              }
            />
            <AddressField
              id="l1-reg-ethereum"
              testId="l1-reg-l1-voter"
              label="Ethereum address (casts the votes)"
              value={pair.ethereum}
              connected={address}
              editable={editable}
              onChange={(ethereumInput) =>
                edit({ ...pair, ethereum: ethereumInput })
              }
            />
          </div>

          {suggestions.length > 0 && (
            <ul className="space-y-2" data-testid="l1-reg-suggested">
              {suggestions.map((a) => (
                <li
                  key={a}
                  className="flex flex-wrap items-center gap-3 rounded-md border border-border/50 bg-muted/30 px-3 py-2 text-sm"
                >
                  <span className="flex-1">
                    On Arbitrum One, <AddressName address={a} /> named this
                    wallet as its Ethereum address.
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="l1-reg-use-suggested"
                    data-arbitrum={a}
                    onClick={() => edit({ ...pair, arbitrum: a })}
                  >
                    Pair with it
                  </Button>
                </li>
              ))}
            </ul>
          )}

          {pairing && arbitrum && ethereum && (
            <PairingSides pairing={pairing} indexed={indexed} />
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
          {!arbitrum && (
            <p className="text-sm text-muted-foreground">
              Enter the Arbitrum One address that holds your votes
              {suggestions.length > 0 ? ", or pick one above" : ""}.
            </p>
          )}

          {status === "paired" && !changing && (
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
              Start over with the connected wallet
            </button>
          )}
        </CardContent>
      </Card>

      {showSteps && !pairing.arbitrumSideOk && (
        <Card variant="glass" data-testid="l1-reg-step-arbitrum">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Landmark className="h-4 w-4 text-muted-foreground" />
              Step 1 · On Arbitrum One
            </CardTitle>
            <CardDescription>
              {ethereum === zeroAddress
                ? "Remove the Ethereum address your Arbitrum One address names."
                : `Your Arbitrum One address names ${shortenAddress(ethereum!)} as its Ethereum address.`}{" "}
              Arbitrum has to confirm it before Ethereum can see it (about a
              week on mainnet), and only a pairing visible before a
              proposal&apos;s snapshot counts for that proposal.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {replacesArbitrumSide && (
              <div className="space-y-2">
                <Notice testId="l1-reg-arbitrum-replaces">
                  On Arbitrum One, <AddressName address={arbitrum!} /> names{" "}
                  <span className="break-all font-mono">
                    {arbitrumNamesNow}
                  </span>{" "}
                  today.{" "}
                  {ethereum === zeroAddress ? (
                    "This step removes it."
                  ) : (
                    <>
                      This step replaces it with{" "}
                      <span className="break-all font-mono">{ethereum}</span>.
                    </>
                  )}{" "}
                  Votes from {shortenAddress(arbitrumNamesNow!)} stop counting
                  on new proposals, and switching back takes about a week.
                </Notice>
                {!step1Ready && (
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
            {isAddressEqual(address, arbitrum!) ? (
              <TxButton
                data-testid="l1-reg-l2-submit"
                state={states["name-ethereum"]}
                idle={
                  ethereum === zeroAddress
                    ? "Remove your Ethereum address"
                    : `Name ${linkPair ? ethereum : shortenAddress(ethereum!)} as your Ethereum address`
                }
                note={
                  pairing.arbitrumSigns
                    ? "Arbitrum One transaction"
                    : `Arbitrum One transaction, sent to the Safe's queue in ${SAFE_WALLET}`
                }
                queueHref={safeAppHref(l2Id, arbitrum!, "queue")}
                disabled={!!busy || !step1Ready}
                onClick={() => void nameEthereum()}
              />
            ) : pairing.arbitrumSigns ? (
              <SwitchWallet
                testId="l1-reg-switch-arbitrum"
                text={
                  <>
                    Connect your Arbitrum One wallet (
                    <AddressName address={arbitrum!} />) to do this step.
                  </>
                }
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
                <AddressName address={arbitrum!} /> is a contract this page
                can&apos;t drive. Have it call{" "}
                <code className="text-xs">
                  DelegateMapping.claim({shortenAddress(ethereum!)})
                </code>{" "}
                on Arbitrum One.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {showSteps && !pairing.ethereumSideOk && (
        <Card variant="glass" data-testid="l1-reg-step-ethereum">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Vote className="h-4 w-4 text-muted-foreground" />
              Step 2 · On Ethereum
            </CardTitle>
            <CardDescription>
              Your Ethereum address names {shortenAddress(arbitrum!)} as its
              Arbitrum One address.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {ethereum === zeroAddress ? (
              <p className="text-sm text-muted-foreground">
                Enter the Ethereum address you vote from.
              </p>
            ) : isAddressEqual(address, ethereum!) ? (
              <>
                {pairing.ethereumNames && (
                  <Notice testId="l1-reg-replaces">
                    This replaces your current pairing with{" "}
                    <AddressName address={pairing.ethereumNames} />. Votes on
                    new proposals will use {shortenAddress(arbitrum!)}&apos;s
                    voting power instead.
                  </Notice>
                )}
                {!pairing.arbitrumSideOk && (
                  <Notice testId="l1-reg-step1-first">
                    Finish step 1 too, or this pairing won&apos;t count. Doing
                    this step first is fine.
                  </Notice>
                )}
                <TxButton
                  data-testid="l1-reg-l1-submit"
                  variant={pairing.arbitrumSideOk ? "default" : "outline"}
                  state={states["name-arbitrum"]}
                  idle={
                    pairing.arbitrumSideOk
                      ? `Name ${shortenAddress(arbitrum!)} as your Arbitrum One address`
                      : "Do it anyway"
                  }
                  note="Ethereum transaction"
                  disabled={!!busy}
                  onClick={() => void nameArbitrum()}
                />
              </>
            ) : (
              <SwitchWallet
                testId="l1-reg-switch-ethereum"
                text={
                  <>
                    Connect your Ethereum wallet (
                    <AddressName address={ethereum!} />) to do this step.
                  </>
                }
                onSwitch={() => open()}
              />
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function AddressField({
  id,
  testId,
  label,
  value,
  connected,
  editable,
  onChange,
  tag,
  extra,
}: {
  id: string;
  testId: string;
  label: string;
  value: string;
  connected: Address;
  editable: boolean;
  onChange: (value: string) => void;
  tag?: string | null;
  extra?: React.ReactNode;
}) {
  const address = asAddress(value);
  const invalid = value !== "" && !address;
  return (
    <div className="space-y-2 rounded-md border border-border/50 bg-muted/20 p-3">
      <Label htmlFor={id}>{label}</Label>
      {editable ? (
        <Input
          id={id}
          data-testid={testId}
          type="text"
          placeholder="0x..."
          value={value}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value.trim())}
          className="font-mono text-sm"
        />
      ) : (
        <p
          className="text-sm"
          data-testid={testId}
          data-value={address ?? undefined}
        >
          {address && <AddressName address={address} link />}
        </p>
      )}
      {invalid && (
        <p className="text-xs text-destructive">
          Enter a valid Ethereum address.
        </p>
      )}
      {address && (isAddressEqual(address, connected) || tag) && (
        <p className="text-xs text-muted-foreground">
          {[isAddressEqual(address, connected) ? "This wallet" : null, tag]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {extra}
    </div>
  );
}

function PairingSides({
  pairing,
  indexed,
}: {
  pairing: Pairing;
  indexed: DelegateRegistration | undefined;
}) {
  const {
    arbitrum,
    ethereum,
    arbitrumNames,
    ethereumNames,
    arbitrumSideOk,
    ethereumSideOk,
    status,
  } = pairing;
  const revoked = !arbitrumNames && !!indexed?.l2Claim?.revoked;
  const visible = arbitrumNames && status !== "same";
  const visibleBy =
    l2ChainId() === ARBITRUM_CHAIN_ID && indexed?.l2Claim?.timestamp
      ? new Date(
          (indexed.l2Claim.timestamp + CONFIRMATION_DAYS * 86_400) * 1000
        ).toLocaleDateString()
      : null;

  return (
    <div className="space-y-2">
      <KeyValueRow
        label={
          <span className="inline-flex items-center gap-1">
            Arbitrum One <ArrowRight className="h-3 w-3" /> names as Ethereum
            address
          </span>
        }
        value={
          <span
            data-testid="l1-reg-l2-claim"
            data-names={arbitrumNames ?? undefined}
            className="inline-flex items-center gap-1"
          >
            <SideMark ok={arbitrumSideOk} />
            {status === "same" && !arbitrumNames ? (
              "Not needed: it signs when voting"
            ) : arbitrumNames ? (
              <AddressName address={arbitrumNames} />
            ) : revoked ? (
              "Nobody (removed)"
            ) : (
              "Nobody yet"
            )}
          </span>
        }
      />
      {visible && (
        <KeyValueRow
          label="Visible on Ethereum"
          value={
            <span data-testid="l1-reg-provable">
              {indexed?.l2ClaimProvable
                ? "Yes"
                : indexed?.l2ClaimProvable === false
                  ? `Not yet, waiting for Arbitrum to confirm${visibleBy ? ` (about ${visibleBy})` : ""}`
                  : "Unknown"}
            </span>
          }
        />
      )}
      <KeyValueRow
        label={
          <span className="inline-flex items-center gap-1">
            Ethereum <ArrowRight className="h-3 w-3" /> names as Arbitrum One
            address
          </span>
        }
        value={
          <span
            data-testid="l1-reg-l1-claim"
            data-names={ethereumNames ?? undefined}
            className="inline-flex items-center gap-1"
          >
            <SideMark ok={ethereumSideOk} />
            {ethereumSideOk && (
              <span data-testid="l1-reg-l1-done" className="sr-only">
                Done
              </span>
            )}
            {ethereumNames ? (
              <AddressName address={ethereumNames} />
            ) : status === "same" ? (
              "Set by your first vote"
            ) : (
              "Nobody yet"
            )}
          </span>
        }
      />
      <p
        className="pt-1 text-sm text-muted-foreground"
        data-testid="l1-reg-status-detail"
      >
        {status === "same"
          ? "You vote from the same address on both chains, so there's nothing to set up. The vote panel pairs it when you vote."
          : status === "paired"
            ? `Paired on both chains. Votes from ${shortenAddress(ethereum)} count with ${shortenAddress(arbitrum)}'s voting power.`
            : status === "broken"
              ? `Broken: on Ethereum ${shortenAddress(ethereum)} names ${shortenAddress(arbitrum)}, but on Arbitrum One ${shortenAddress(arbitrum)} ${arbitrumNames ? `names ${shortenAddress(arbitrumNames)}` : "names nobody"}. Votes from ${shortenAddress(ethereum)} won't count on new proposals until this is fixed.`
              : `Not paired yet: ${[
                  arbitrumSideOk ? null : "step 1 on Arbitrum One",
                  ethereumSideOk ? null : "step 2 on Ethereum",
                ]
                  .filter(Boolean)
                  .join(" and ")} still to do.`}
      </p>
    </div>
  );
}

function SideMark({ ok }: { ok: boolean }) {
  return ok ? (
    <Check
      className="h-4 w-4 text-green-600 dark:text-green-400"
      aria-label="Done"
    />
  ) : (
    <span
      className="inline-block h-1.5 w-1.5 rounded-full bg-muted-foreground/60"
      aria-label="Not done"
    />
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
