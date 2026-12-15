"use client";

import { useAppKit } from "@reown/appkit/react";
import { useQuery } from "@tanstack/react-query";
import { Check, Info, Loader2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type Address,
  createPublicClient,
  encodeFunctionData,
  formatUnits,
  getAddress,
  type Hex,
  http,
  isAddress,
  isAddressEqual,
  parseAbi,
  type PublicClient,
  type ReplacementReason,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from "viem";
import {
  useAccount,
  usePublicClient,
  useSendTransaction,
  useSignTypedData,
  useWriteContract,
} from "wagmi";

import { TxLink } from "@/components/l1-voting/TxLink";
import { Button } from "@/components/ui/Button";
import { ErrorBoundary } from "@/components/ui/ErrorBoundary";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/Popover";
import {
  isLocalChainsEnabled,
  l1VotingChainId,
  LOCAL_L2_RPC_URL,
} from "@/config/chains";
import { useSettingsSheet } from "@/context/SettingsSheetContext";
import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { env } from "@/env";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import { useL1Pairing } from "@/hooks/use-l1-pairing";
import { useRpcSettings } from "@/hooks/use-rpc-settings";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { formatVotingPower, shortenAddress } from "@/lib/format-utils";
import { estimateL1BlockDate } from "@/lib/l1-proposal";
import { l1VotingApi } from "@/lib/l1-voting/api";
import {
  claimTypedData,
  type EncodedTx,
  ENDED_UNLOCKED,
  l1ClaimTransaction,
  type LaterVote,
  type LaterVoteBlocker,
  type ProofCall,
  proofTransaction,
  readLaterVote,
  type VoteStepKind,
  voteSteps,
} from "@/lib/l1-voting/later-vote";
import { registrationHref } from "@/lib/l1-voting/pairing";
import type { PinnedDeployment } from "@/lib/l1-voting/trust";

const SUPPORT = [
  { value: 1, label: "For" },
  { value: 0, label: "Against" },
  { value: 2, label: "Abstain" },
] as const;

type ReadyVote = Extract<LaterVote, { status: "ready" }>;
type RowStatus = "todo" | "wallet" | "confirming" | "done";
type RunRow = { kind: VoteStepKind; status: RowStatus; tx?: Hex };
const STEP_ORDER: VoteStepKind[] = ["sign", "proofs", "claim", "vote"];

const GET_VOTES_ABI = parseAbi([
  "function getVotes(address account) view returns (uint256)",
]);
/** Suggested Arbitrum One addresses listed before "Show more". */
const SUGGESTED_SHOWN = 3;

/** Thrown by the run's wallet calls once the panel that started the run has unmounted. */
class RunCancelledError extends Error {
  constructor() {
    super("The vote panel closed; the run stopped.");
    this.name = "RunCancelledError";
  }
}

/** The chain says this vote can't go ahead (already voted, closed, ...). */
class VoteBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoteBlockedError";
  }
}

/**
 * Transactions sent and not yet mined, keyed by chain, account, target and calldata. It lives
 * outside the panel so that a re-read after a slow receipt, or a panel mounted again, waits on the
 * transaction already sent instead of asking the wallet to send it again.
 */
const unmined = new Map<string, Hex>();

/** Reads older than the block of the last mined step are retried this often, this far apart. */
const STALE_READ_ATTEMPTS = 3;
const STALE_READ_DELAY_MS = 2_000;
/** Each round mines one step; a vote needs at most two before the vote itself. */
const MAX_ROUNDS = 4;

/**
 * Vote on an L1 voting proposal, after its first vote. The first voter's script locks the
 * snapshot; this panel then proves the connected address's delegate against it (voting power, and
 * the delegate's link to this address), claims the delegate on Ethereum if needed, and votes.
 *
 * Every read for the vote uses the user's own RPCs: Ethereum through the wallet's chain config, and
 * Arbitrum One (an archive node) through the RPC settings. Every transaction is encoded in
 * lib/l1-voting/later-vote.ts against the pinned deployment; the indexer only suggests delegates.
 */
type L1VotePanelProps = {
  proposalId: string;
  governorAddress: string;
  deployment: PinnedDeployment | null | undefined;
  /** Set when the page could not confirm the proposal's content on Ethereum. */
  blockedReason?: string | null;
};

export function L1VotePanel(props: L1VotePanelProps) {
  // A new connected account starts from a fresh panel: its own delegate, no earlier vote or run.
  // A render error stays inside the panel instead of taking the proposal page down.
  const { address } = useAccount();
  return (
    <ErrorBoundary
      key={address ?? "disconnected"}
      fallback={(error, reset) => (
        <div
          data-testid="l1-vote-panel-error"
          className="rounded-lg border p-4 space-y-3"
        >
          <p className="text-sm text-destructive">
            The vote panel failed: {error.message}
          </p>
          <Button variant="outline" onClick={reset}>
            Try again
          </Button>
        </div>
      )}
    >
      <VotePanel {...props} />
    </ErrorBoundary>
  );
}

/** Arbitrum One from the RPC settings (an archive node), or the local testnode's. */
function useArbitrumClient(): {
  client: PublicClient | undefined;
  url: string;
} {
  const { l2Rpc, isHydrated } = useRpcSettings();
  const url = isLocalChainsEnabled() ? LOCAL_L2_RPC_URL : l2Rpc;
  const client = useMemo(
    () =>
      isHydrated
        ? createPublicClient({
            transport: http(url, { timeout: 30_000, retryCount: 1 }),
          })
        : undefined,
    [url, isHydrated]
  );
  return { client, url };
}

function Addr({
  value,
  full,
}: {
  value: Address;
  /** Show every character, where a look-alike address must not pass. */
  full?: boolean;
}) {
  return (
    <span className={`font-mono${full ? " break-all" : ""}`} title={value}>
      {full ? value : shortenAddress(value)}
    </span>
  );
}

/** A step's number, a spinner while it runs, or a check once done: a progress marker, not a control. */
function StepMarker({
  n,
  state,
}: {
  n: number;
  state: "todo" | "active" | "done";
}) {
  const base =
    "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold";
  if (state === "done")
    return (
      <span className={`${base} bg-green-600 text-white`} aria-label="Done">
        <Check className="h-3.5 w-3.5" strokeWidth={3} />
      </span>
    );
  if (state === "active")
    return (
      <span
        className={`${base} bg-primary text-primary-foreground`}
        aria-label="In progress"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      </span>
    );
  return (
    <span className={`${base} bg-muted text-muted-foreground`} aria-hidden>
      {n}
    </span>
  );
}

function VotePanel({
  proposalId,
  governorAddress,
  deployment,
  blockedReason,
}: L1VotePanelProps) {
  const { address, isConnected } = useAccount();
  const { open } = useAppKit();
  const { openSettings } = useSettingsSheet();
  const chainId = l1VotingChainId();
  const l1 = usePublicClient({ chainId });
  // The URL keys the reads, so a new Arbitrum RPC from the settings reads again at once.
  const { client: l2, url: l2Url } = useArbitrumClient();
  const { ensure } = useEnsureChain(chainId);
  const { sendTransactionAsync } = useSendTransaction();
  const { signTypedDataAsync } = useSignTypedData();
  const { writeContractAsync } = useWriteContract();

  const [support, setSupport] = useState<number>(1);
  const [delegateInput, setDelegateInput] = useState("");
  const [choosingDelegate, setChoosingDelegate] = useState(false);
  const [rows, setRows] = useState<RunRow[]>([]);
  const [running, setRunning] = useState(false);
  const [voteTx, setVoteTx] = useState<Hex | null>(null);
  // A run outlives a render; once the panel unmounts it must not prompt the wallet again.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const governorMismatch =
    !!deployment &&
    !isAddressEqual(governorAddress as Address, deployment.governor);

  // The delegate this address votes for: the one it claimed on Ethereum, else itself, unless the
  // voter names another.
  const {
    data: claimedOnL1,
    status: claimStatus,
    error: claimError,
    refetch: refetchClaim,
  } = useQuery({
    queryKey: ["l1-voting", "l1-claim", chainId, address],
    queryFn: () =>
      l1!.readContract({
        address: deployment!.l1DelegateMapping,
        abi: DelegateMappingAbi,
        functionName: "claimed",
        args: [address!],
      }),
    enabled: !!l1 && !!deployment && !!address,
  });
  const typedDelegate = isAddress(delegateInput)
    ? getAddress(delegateInput)
    : null;
  // An address that already names a delegate on Ethereum votes for that delegate, and changing it
  // happens on the registration page, not here. Until the L1 claim is read the delegate is
  // unknown, and a failed read leaves it unknown: guessing the voter itself would offer to
  // re-pair an address that names a Safe.
  const linkedDelegate =
    claimedOnL1 && claimedOnL1 !== zeroAddress ? getAddress(claimedOnL1) : null;
  // Both sides of that pairing, read now: on Arbitrum One the linked address has to name this one
  // too (or be this one, signing at vote time). If not, votes from here stop counting on new
  // proposals.
  const { data: pairing } = useL1Pairing({
    l1,
    l2,
    deployment,
    arbitrum: linkedDelegate,
    ethereum: address,
  });
  const forDelegate: Address | null =
    claimStatus !== "success"
      ? null
      : (linkedDelegate ?? typedDelegate ?? address ?? null);

  const stopReason =
    deployment === null
      ? "L1 voting is not deployed on this network."
      : governorMismatch
        ? "This page's governor is not the L1 voting governor this site knows, so voting is disabled."
        : (blockedReason ?? null);

  // Arbitrum One addresses that named this address as their Ethereum address, from the indexer.
  // Only ever offered as a choice: picking one re-reads everything from the chain, so a wrong
  // suggestion ends in a blocker, never a transaction.
  const { data: registrations } = useQuery({
    queryKey: ["l1-voting", "registrations"],
    queryFn: () => l1VotingApi.registrations(),
    enabled:
      !!address &&
      !!deployment &&
      !stopReason &&
      claimStatus === "success" &&
      !linkedDelegate,
    staleTime: 60_000,
    retry: false,
  });
  const suggested = useMemo(() => {
    if (!address || !registrations) return [];
    const seen = new Set<string>();
    const out: Address[] = [];
    for (const r of registrations) {
      if (!isAddress(r.l2Delegate) || !isAddress(r.l1Address)) continue;
      if (!isAddressEqual(r.l1Address, address)) continue;
      const delegate = getAddress(r.l2Delegate);
      if (isAddressEqual(delegate, address) || seen.has(delegate)) continue;
      seen.add(delegate);
      out.push(delegate);
    }
    return out;
  }, [registrations, address]);
  // Each suggestion's voting power on Arbitrum One now, to put the ones that hold votes first.
  // Anyone can name this address, so the list can hold strangers. Only shown: picking one re-reads
  // everything. A failed read leaves the indexer's order.
  const { data: suggestedPowers } = useQuery({
    queryKey: [
      "l1-voting",
      "suggested-powers",
      l2Url,
      deployment?.l2Token,
      suggested,
    ],
    queryFn: async () => {
      // Multicall3 sits at the same address on both chains.
      const results = await l2!.multicall({
        multicallAddress: deployment!.multicall3,
        allowFailure: true,
        contracts: suggested.map((d) => ({
          address: deployment!.l2Token,
          abi: GET_VOTES_ABI,
          functionName: "getVotes",
          args: [d],
        })),
      });
      const powers = new Map<Address, bigint>();
      results.forEach((r, i) => {
        if (r.status === "success") powers.set(suggested[i]!, r.result);
      });
      return powers;
    },
    enabled: !!l2 && !!deployment && suggested.length > 0,
    staleTime: 60_000,
    retry: false,
  });

  const read = (delegate: Address, voter: Address) =>
    readLaterVote(
      { l1: l1!, l2: l2!, deployment: deployment! },
      { proposalId: BigInt(proposalId), delegate, l1Voter: voter }
    );
  const ready =
    !!l1 && !!l2 && !!deployment && !!address && !!forDelegate && !stopReason;
  const {
    data: vote,
    error: readError,
    refetch,
  } = useQuery({
    queryKey: [
      "l1-voting",
      "later-vote",
      chainId,
      proposalId,
      forDelegate,
      address,
      l2Url,
    ],
    queryFn: () => read(forDelegate!, address!),
    enabled: ready && !running,
    // A ready vote with proofs still to build read them from an archive node; polling would repeat
    // those reads every time. The run reads everything again before it sends, so stop here.
    refetchInterval: (query) =>
      running ||
      (query.state.data?.status === "ready" &&
        query.state.data.proofCalls.length > 0)
        ? false
        : 15_000,
    retry: 1,
  });

  // The snapshot's Arbitrum block, dated, for the voting power line.
  const l2Block = vote?.status === "ready" ? vote.l2Block : null;
  const { data: l2BlockTime } = useQuery({
    queryKey: ["l1-voting", "l2-block-time", l2Block?.toString()],
    queryFn: async () =>
      new Date(
        Number((await l2!.getBlock({ blockNumber: l2Block! })).timestamp) * 1000
      ),
    enabled: !!l2 && l2Block !== null,
    staleTime: Infinity,
  });

  async function runVote() {
    if (!address || !forDelegate || !l1 || !l2 || !deployment) return;
    const delegate = forDelegate;
    setRunning(true);
    setVoteTx(null);
    const live = () => {
      if (!mounted.current) throw new RunCancelledError();
    };
    const setRow = (kind: VoteStepKind, status: RowStatus, tx?: Hex) =>
      setRows((current) => {
        const next = current.some((r) => r.kind === kind)
          ? current.map((r) =>
              r.kind === kind ? { ...r, status, tx: tx ?? r.tx } : r
            )
          : [...current, { kind, status, tx }];
        return next.sort(
          (a, b) => STEP_ORDER.indexOf(a.kind) - STEP_ORDER.indexOf(b.kind)
        );
      });
    // The block of the last receipt: a read from an older head may still list that step.
    let minedAt = BigInt(0);
    // Steps this run saw mined successfully. A read still stale after its retries can list one
    // as missing; sending it again would only revert, so it counts as done.
    const mined = new Map<string, Hex>();
    const fresh = async () => {
      for (let attempt = 1; ; attempt++) {
        live();
        const next = await read(delegate, address);
        if (next.head >= minedAt || attempt >= STALE_READ_ATTEMPTS) return next;
        await new Promise((r) => setTimeout(r, STALE_READ_DELAY_MS));
      }
    };
    // Send once per chain, account, target and calldata, and wait for the receipt. After a wait
    // that timed out the transaction may still be pending, so the hash is kept and waited on again.
    const sendOnce = async (
      tx: EncodedTx,
      send: () => Promise<Hex>,
      onSent: (hash: Hex) => void
    ) => {
      const key = [chainId, address, tx.to, tx.data].join(":").toLowerCase();
      const done = mined.get(key);
      if (done) return done;
      let hash = unmined.get(key);
      if (!hash) {
        live();
        hash = await send();
        unmined.set(key, hash);
      }
      onSent(hash);
      live();
      try {
        // The wallet can speed a transaction up (repriced: same call, new hash) or cancel or
        // replace it with another call. viem then resolves with the replacement's receipt, whose
        // success says nothing about this step.
        const replaced: {
          current: { reason: ReplacementReason; hash: Hex } | null;
        } = { current: null };
        const receipt = await l1.waitForTransactionReceipt({
          hash,
          onReplaced: ({ reason, transactionReceipt }) => {
            replaced.current = {
              reason,
              hash: transactionReceipt.transactionHash,
            };
          },
        });
        unmined.delete(key);
        if (receipt.blockNumber > minedAt) minedAt = receipt.blockNumber;
        live();
        const replacement = replaced.current;
        if (replacement && replacement.reason !== "repriced")
          throw new Error(
            replacement.reason === "cancelled"
              ? "The transaction was cancelled in your wallet."
              : "The transaction was replaced in your wallet by a different one."
          );
        if (receipt.status !== "success")
          throw new Error("The transaction failed on Ethereum.");
        const minedHash = replacement?.hash ?? hash;
        mined.set(key, minedHash);
        return minedHash;
      } catch (error) {
        if (!(error instanceof WaitForTransactionReceiptTimeoutError))
          unmined.delete(key);
        throw error;
      }
    };
    // The delegate's signed claim, for the assertion it was signed over.
    const signed: { current: { assertionHash: Hex; value: Hex } | null } = {
      current: null,
    };
    const proofsFor = (v: LaterVote) =>
      v.status === "ready"
        ? proofTransaction(
            deployment,
            v,
            delegate,
            address,
            signed.current?.assertionHash === v.assertionHash
              ? signed.current.value
              : undefined
          )
        : null;
    // One permissionless or voter step. If it fails but a re-read shows it is no longer needed
    // (another account proved the same values first), the run goes on.
    const step = async (
      kind: VoteStepKind,
      tx: EncodedTx,
      stillNeeded: (v: LaterVote) => boolean
    ) => {
      setRow(kind, "wallet");
      try {
        const hash = await sendOnce(
          tx,
          () =>
            sendTransactionAsync({
              account: address,
              to: tx.to,
              data: tx.data,
              chainId,
            }),
          (h) => setRow(kind, "confirming", h)
        );
        setRow(kind, "done", hash);
      } catch (error) {
        if (isUserRejectedError(error) || error instanceof RunCancelledError)
          throw error;
        const again = await fresh();
        // A smaller proofs bundle means another account proved part of it first: the next round
        // sends the rest. After a timed-out wait the bundle may still be pending, so not then.
        const rest = kind === "proofs" ? proofsFor(again) : null;
        if (
          rest &&
          (rest.to !== tx.to || rest.data !== tx.data) &&
          !(error instanceof WaitForTransactionReceiptTimeoutError)
        ) {
          setRow(kind, "todo");
          return;
        }
        if (stillNeeded(again)) throw error;
        setRow(kind, "done");
      }
    };

    try {
      await ensure();
      let v = await fresh();
      if (v.status === "ready")
        setRows(voteSteps(v).map((kind) => ({ kind, status: "todo" })));
      for (let round = 0; ; round++) {
        if (v.status === "blocked")
          throw new VoteBlockedError(
            blockerCopy(v.blocker, {
              chainId,
              head: v.head,
              delegate,
              voter: address,
            }).body
          );
        if (round >= MAX_ROUNDS)
          throw new Error(
            "Ethereum still lists a step as missing after it was mined. Try again in a minute."
          );
        if (
          v.needsSignature &&
          signed.current?.assertionHash !== v.assertionHash
        ) {
          setRow("sign", "wallet");
          live();
          // Built here from the pinned mirror, the locked assertion and this voter.
          const value = await signTypedDataAsync({
            ...claimTypedData(
              deployment.l1ChainId,
              deployment.stateMirror,
              v.assertionHash,
              address
            ),
            account: address,
          });
          signed.current = { assertionHash: v.assertionHash, value };
          setRow("sign", "done");
          live();
        }
        const proofs = proofsFor(v);
        if (proofs) {
          await step("proofs", proofs, (again) => proofsFor(again) !== null);
          v = await fresh();
          continue;
        }
        if (v.l1Claim) {
          await step(
            "claim",
            l1ClaimTransaction(deployment, delegate),
            (again) => again.status === "ready" && again.l1Claim !== null
          );
          v = await fresh();
          continue;
        }
        break;
      }

      // The pinned governor, this page's proposal, the voter's choice.
      const args = [BigInt(proposalId), support] as const;
      setRow("vote", "wallet");
      const hash = await sendOnce(
        {
          to: deployment.governor,
          data: encodeFunctionData({
            abi: L1ArbitrumGovernorAbi,
            functionName: "castVote",
            args,
          }),
        },
        () =>
          writeContractAsync({
            account: address,
            address: deployment.governor,
            abi: L1ArbitrumGovernorAbi,
            functionName: "castVote",
            args,
            chainId,
          }),
        (h) => setRow("vote", "confirming", h)
      );
      setRow("vote", "done", hash);
      setVoteTx(hash);
      toast.success("Vote recorded on Ethereum");
    } catch (error) {
      if (error instanceof RunCancelledError) return;
      // What is left is re-read from the chain; the next run starts from that.
      setRows([]);
      if (error instanceof VoteBlockedError)
        toast.error(error.message, { id: "l1-vote" });
      else if (!isUserRejectedError(error))
        toast.error(getErrorMessage(error, "vote"), { id: "l1-vote" });
    } finally {
      setRunning(false);
      void refetch();
    }
  }

  if (!isConnected || !address)
    return (
      <div
        data-testid="l1-vote-panel"
        className="rounded-lg border p-4 space-y-3"
      >
        <h3 className="font-semibold">Vote on Ethereum</h3>
        <p className="text-sm text-muted-foreground">
          Connect the Ethereum address that votes for your delegate.
        </p>
        <Button onClick={() => open()}>Connect wallet</Button>
      </div>
    );

  const supportLabel = SUPPORT.find((s) => s.value === support)?.label ?? "For";
  const ctx = {
    chainId,
    head: vote?.head ?? BigInt(0),
    delegate: forDelegate ?? address,
    voter: address,
  };

  return (
    <div
      data-testid="l1-vote-panel"
      data-state={
        voteTx
          ? "done"
          : stopReason
            ? "stopped"
            : (vote?.status ??
              (readError || claimStatus === "error" ? "error" : "loading"))
      }
      className="rounded-lg border p-4 space-y-4"
    >
      <h3 className="font-semibold">Vote on Ethereum</h3>

      {forDelegate && !stopReason && (
        <VotingAs
          voter={address}
          delegate={forDelegate}
          linked={!!linkedDelegate}
          brokenLink={
            pairing?.status === "broken"
              ? { names: pairing.arbitrumNames }
              : null
          }
          choosing={choosingDelegate}
          disabled={running}
          input={delegateInput}
          suggested={suggested}
          suggestedPowers={suggestedPowers}
          onChoose={() => setChoosingDelegate(true)}
          onInput={setDelegateInput}
          onPick={(delegate) => {
            setDelegateInput(delegate);
            setChoosingDelegate(false);
          }}
        />
      )}

      {stopReason ? (
        <p data-testid="l1-vote-stopped" className="text-sm text-destructive">
          {stopReason}
        </p>
      ) : voteTx ? (
        <div data-testid="l1-vote-done" className="space-y-1">
          <p className="text-sm font-medium text-green-700 dark:text-green-400">
            Your {supportLabel} vote is recorded.
          </p>
          <TxLink hash={voteTx} chainId={chainId} />
        </div>
      ) : claimStatus === "error" ? (
        <div data-testid="l1-vote-claim-error" className="space-y-2">
          <p className="text-sm text-destructive">
            Couldn&apos;t read this address&apos;s pairing on Ethereum:{" "}
            {claimError.message}
          </p>
          <Button variant="outline" onClick={() => void refetchClaim()}>
            Try again
          </Button>
        </div>
      ) : !vote && readError ? (
        <div data-testid="l1-vote-error" className="space-y-2">
          <p className="text-sm text-destructive">
            Couldn&apos;t read this vote from Ethereum: {readError.message}
          </p>
          <Button variant="outline" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      ) : !vote ? (
        <p
          data-testid="l1-vote-loading"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Loader2 className="h-4 w-4 animate-spin" /> Checking your voting
          power…
        </p>
      ) : vote.status === "blocked" && !running ? (
        <Blocked
          blocker={vote.blocker}
          ctx={ctx}
          onOpenRpcSettings={() => openSettings("rpc")}
        />
      ) : (
        <Ready
          vote={vote.status === "ready" ? vote : null}
          rows={rows}
          running={running}
          support={support}
          supportLabel={supportLabel}
          onSupport={setSupport}
          onVote={runVote}
          l2BlockTime={l2BlockTime ?? null}
          ctx={ctx}
        />
      )}
    </div>
  );
}

/**
 * Arbitrum One addresses that, the indexer says, named this address as their Ethereum address.
 * Anyone can name any address, so the ones with voting power come first, each shows in full, and
 * only a few show until asked.
 */
function SuggestedDelegates({
  suggested,
  powers,
  disabled,
  onPick,
}: {
  suggested: Address[];
  powers: ReadonlyMap<Address, bigint> | undefined;
  disabled: boolean;
  onPick: (delegate: Address) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  if (suggested.length === 0) return null;
  const powerOf = (d: Address) => powers?.get(d) ?? BigInt(-1);
  const sorted = powers
    ? [...suggested].sort((a, b) =>
        powerOf(b) > powerOf(a) ? 1 : powerOf(b) < powerOf(a) ? -1 : 0
      )
    : suggested;
  const shown = showAll ? sorted : sorted.slice(0, SUGGESTED_SHOWN);
  return (
    <div className="space-y-1">
      <p
        className="text-xs text-muted-foreground"
        data-testid="l1-vote-suggested-note"
      >
        Anyone on Arbitrum One can name this address as its Ethereum address, so
        being listed here proves nothing. Pick one only if you know who runs it.
      </p>
      <ul className="space-y-1" data-testid="l1-vote-suggested">
        {shown.map((d) => {
          const power = powers?.get(d);
          return (
            <li
              key={d}
              className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs"
            >
              <span className="min-w-0 flex-1">
                The indexer says <Addr value={d} full /> named this address as
                its Ethereum address.
                {power !== undefined && (
                  <span
                    className="block text-muted-foreground"
                    data-testid="l1-vote-suggested-power"
                  >
                    Voting power on Arbitrum One: {formatVotingPower(power)} ARB
                  </span>
                )}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="l1-vote-use-suggested"
                data-delegate={d}
                disabled={disabled}
                onClick={() => onPick(d)}
              >
                Vote with its votes
              </Button>
            </li>
          );
        })}
      </ul>
      {sorted.length > shown.length && (
        <button
          type="button"
          className="text-xs text-muted-foreground underline"
          data-testid="l1-vote-suggested-more"
          onClick={() => setShowAll(true)}
        >
          Show {sorted.length - shown.length} more
        </button>
      )}
    </div>
  );
}

function VotingAs({
  voter,
  delegate,
  linked,
  brokenLink,
  choosing,
  disabled,
  input,
  suggested,
  suggestedPowers,
  onChoose,
  onInput,
  onPick,
}: {
  voter: Address;
  delegate: Address;
  /** This address already names the delegate on Ethereum: no picking here. */
  linked: boolean;
  /** Linked on Ethereum, but on Arbitrum One the delegate doesn't name this address. */
  brokenLink: { names: Address | null } | null;
  choosing: boolean;
  disabled: boolean;
  input: string;
  suggested: Address[];
  /** Arbitrum One voting power by suggested address, where it could be read. */
  suggestedPowers: ReadonlyMap<Address, bigint> | undefined;
  onChoose: () => void;
  onInput: (value: string) => void;
  onPick: (delegate: Address) => void;
}) {
  const self = isAddressEqual(voter, delegate);
  const others = suggested.filter((d) => !isAddressEqual(d, delegate));
  const invalid = choosing && input !== "" && !isAddress(input);
  const header = (
    <p>
      Voting with the Arbitrum One votes delegated to <Addr value={delegate} />
      {self ? (
        " (this address)"
      ) : (
        <>
          , from <Addr value={voter} />
        </>
      )}
    </p>
  );
  if (linked && brokenLink)
    return (
      <div
        className="space-y-2 text-sm"
        data-testid="l1-vote-as"
        data-linked="broken"
      >
        {header}
        <div
          data-testid="l1-vote-link-broken"
          className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2"
        >
          <p className="font-medium">Your address pairing is broken</p>
          <p className="text-xs text-muted-foreground">
            On Ethereum this address is paired with <Addr value={delegate} />,
            but on Arbitrum One <Addr value={delegate} />{" "}
            {brokenLink.names ? (
              <>
                names <Addr value={brokenLink.names} /> as its Ethereum address
              </>
            ) : (
              "hasn't named this address as its Ethereum address"
            )}
            . Votes from this address won&apos;t count on new proposals until
            both sides name each other again.
          </p>
          <Button asChild size="sm" variant="outline">
            <Link
              href={registrationHref({ arbitrum: delegate, ethereum: voter })}
              data-testid="l1-vote-fix-link"
            >
              Fix pairing
            </Link>
          </Button>
        </div>
      </div>
    );
  if (linked)
    return (
      <div
        className="space-y-1 text-sm"
        data-testid="l1-vote-as"
        data-linked="true"
      >
        {header}
        <p className="text-xs text-muted-foreground">
          {self
            ? "Paired on Ethereum with the same address on Arbitrum One."
            : "Paired on Ethereum with this Arbitrum One address."}{" "}
          <Link
            href={registrationHref({ arbitrum: delegate, ethereum: voter })}
            data-testid="l1-vote-change-delegate"
            className="underline"
          >
            Change pairing
          </Link>
        </p>
      </div>
    );
  return (
    <div className="space-y-2 text-sm" data-testid="l1-vote-as">
      {header}
      <SuggestedDelegates
        suggested={others}
        powers={suggestedPowers}
        disabled={disabled}
        onPick={onPick}
      />
      {choosing ? (
        <label className="block space-y-1">
          <span className="text-xs text-muted-foreground">
            Your Arbitrum One address that holds the votes (for example a Safe)
          </span>
          <input
            data-testid="l1-vote-delegate-input"
            className="w-full rounded border bg-background p-2 font-mono"
            placeholder="0x…"
            value={input}
            disabled={disabled}
            aria-invalid={invalid}
            onChange={(e) => onInput(e.target.value.trim())}
          />
          {invalid && (
            <span
              data-testid="l1-vote-delegate-invalid"
              className="block text-xs text-destructive"
            >
              Enter a full address: 0x followed by 40 hex characters.
            </span>
          )}
        </label>
      ) : (
        <button
          type="button"
          data-testid="l1-vote-choose-delegate"
          className="text-xs text-muted-foreground underline"
          onClick={onChoose}
          disabled={disabled}
        >
          Are your votes on a different Arbitrum One address, like a Safe?
        </button>
      )}
      {(!self || choosing) && (
        <button
          type="button"
          data-testid="l1-vote-use-own"
          className="block text-xs text-muted-foreground underline"
          onClick={() => onPick(voter)}
          disabled={disabled}
        >
          Use the votes delegated to this same address instead
        </button>
      )}
    </div>
  );
}

type CopyCtx = {
  chainId: number;
  head: bigint;
  delegate: Address;
  voter: Address;
};

const short = (a: Address) => shortenAddress(a);

/** One sentence for each proposal state that ends voting. */
const CLOSED_BODY: Partial<Record<string, string>> = {
  Canceled: "This proposal was canceled.",
  Defeated: "This proposal was defeated.",
  Succeeded: "This proposal passed.",
  Queued: "This proposal passed and is queued for execution.",
  Expired: "This proposal expired before it was executed.",
  Executed: "This proposal passed and was executed.",
};

/** What to tell the voter when the chain says the vote can't go ahead. All of it is this app's text. */
export function blockerCopy(
  blocker: LaterVoteBlocker,
  ctx: CopyCtx
): { title: string; body: string; registration?: boolean; rpc?: boolean } {
  switch (blocker.code) {
    case "NOT_STARTED": {
      const at = estimateL1BlockDate(
        Number(blocker.snapshotBlock),
        Number(ctx.head),
        ctx.chainId
      );
      return {
        title: "Voting hasn't started",
        body: `Voting opens at Ethereum block ${blocker.snapshotBlock.toLocaleString()} (about ${at.toLocaleString()}).`,
      };
    }
    case "NOT_LOCKED":
      return {
        title: "Waiting for the first vote",
        body: "Voting on this site opens after the first vote. The first vote is cast by script and locks the snapshot that sets everyone's voting power. Check back later.",
      };
    case "CLOSED":
      return {
        title: "Voting has closed",
        body:
          blocker.state === ENDED_UNLOCKED
            ? "Voting ended without a first vote, so the snapshot was never locked and no votes count."
            : (CLOSED_BODY[blocker.state] ??
              `This proposal is ${blocker.state.toLowerCase()}.`),
      };
    case "ALREADY_VOTED":
      return {
        title: "You've voted",
        body: "This address has already voted on this proposal.",
      };
    case "OTHER_L1_ADDRESS":
      return {
        title: "Paired with another Ethereum address",
        body: `For this proposal, ${short(ctx.delegate)} votes from ${short(blocker.registered)}. Connect that wallet to vote.`,
      };
    case "NO_VOTING_POWER":
      return {
        title: "No voting power for this proposal",
        body: `${short(ctx.delegate)} had no delegated ARB at the snapshot (Arbitrum One block ${blocker.l2Block.toLocaleString()}).`,
      };
    case "NEEDS_L2_CLAIM": {
      const why = blocker.delegateIsContract
        ? `${short(ctx.delegate)} is a contract, so it can't sign for this address. On Arbitrum One it has to name ${short(ctx.voter)} as its Ethereum address.`
        : blocker.claimed
          ? `On Arbitrum One, ${short(ctx.delegate)} names ${short(blocker.claimed)} as its Ethereum address, not ${short(ctx.voter)}.`
          : `On Arbitrum One, ${short(ctx.delegate)} hasn't named ${short(ctx.voter)} as its Ethereum address.`;
      return {
        title: "Finish pairing your addresses first",
        body: `${why} Only pairings made before the snapshot count for this proposal.`,
        registration: true,
      };
    }
    case "L2_UNREADABLE":
      return {
        title: "Couldn't read Arbitrum One",
        body: `Your vote is proven against Arbitrum One state at block ${blocker.l2Block.toLocaleString()}, which needs an archive node. Your Arbitrum RPC couldn't serve it (${blocker.detail}).`,
        rpc: true,
      };
  }
}

function Blocked({
  blocker,
  ctx,
  onOpenRpcSettings,
}: {
  blocker: LaterVoteBlocker;
  ctx: CopyCtx;
  onOpenRpcSettings: () => void;
}) {
  const copy = blockerCopy(blocker, ctx);
  return (
    <div
      data-testid="l1-vote-blocked"
      data-code={blocker.code}
      className="space-y-2"
    >
      <p className="text-sm font-medium">{copy.title}</p>
      <p className="text-sm text-muted-foreground">{copy.body}</p>
      {copy.registration && (
        <Button asChild variant="outline">
          <Link
            href={registrationHref({
              arbitrum: ctx.delegate,
              ethereum: ctx.voter,
            })}
          >
            Finish pairing
          </Link>
        </Button>
      )}
      {copy.rpc && (
        <Button variant="outline" onClick={onOpenRpcSettings}>
          Open RPC settings
        </Button>
      )}
    </div>
  );
}

function stepCopy(
  kind: VoteStepKind,
  vote: ReadyVote | null,
  ctx: CopyCtx
): { text: string; cost: string } {
  switch (kind) {
    case "sign":
      return {
        // Only asked of an EOA delegate voting from its own address.
        text: "Sign a message pairing this address with the same address on Arbitrum One",
        cost: "Free",
      };
    case "proofs":
      return {
        text: "Submit your voting power proof to Ethereum",
        cost: "1 transaction",
      };
    case "claim": {
      const replaces = vote?.l1Claim?.replaces;
      return {
        text: replaces
          ? `Re-pair this address on Ethereum from ${short(replaces)} to ${short(ctx.delegate)}`
          : isAddressEqual(ctx.delegate, ctx.voter)
            ? "Pair this address with the same address on Arbitrum One"
            : `Pair this address with your Arbitrum One address ${short(ctx.delegate)}`,
        cost: "1 transaction, one time",
      };
    }
    case "vote":
      return { text: "Cast your vote", cost: "1 transaction" };
  }
}

const PROOF_METHOD: Record<ProofCall["kind"], string> = {
  votes: "proveVotes",
  delegateMappingRoot: "proveDelegateMappingStorageRoot",
  l1Address: "proveL1Address",
};

/**
 * The contract calls behind a step, in the order the transaction makes them. Mirrors
 * proofTransaction and the run in L1VotePanel; the test decodes the sends to keep them in step.
 */
export function stepCalls(
  kind: VoteStepKind,
  vote: ReadyVote | null
): { calls: string[]; note?: string } {
  switch (kind) {
    case "sign":
      return {
        calls: ["ClaimL1Address (EIP-712, for L2StateMirror)"],
        note: "A signature, not a transaction. The next step submits it with L2StateMirror.claimL1AddressBySig.",
      };
    case "proofs": {
      const calls = [
        ...(vote?.proofCalls.map((c) => PROOF_METHOD[c.kind]) ?? []),
        ...(vote?.needsSignature ? ["claimL1AddressBySig"] : []),
      ].map((method) => `L2StateMirror.${method}`);
      if (calls.length === 0) return { calls: ["L2StateMirror"] };
      return calls.length > 1
        ? {
            calls,
            note: "Sent as one Multicall3.aggregate3 transaction. If any call fails, none of them apply.",
          }
        : { calls };
    }
    case "claim":
      return { calls: ["DelegateMapping.claim"], note: "On Ethereum." };
    case "vote":
      return { calls: ["L1ArbitrumGovernor.castVote"] };
  }
}

function StepCalls({
  n,
  kind,
  vote,
}: {
  n: number;
  kind: VoteStepKind;
  vote: ReadyVote | null;
}) {
  const { calls, note } = stepCalls(kind, vote);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Contract calls for step ${n}`}
          data-testid={`l1-vote-step-calls-${kind}`}
          className="mt-0.5 rounded-full text-muted-foreground hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        >
          <Info className="h-4 w-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={`Contract calls for step ${n}`}
        className="w-auto max-w-sm space-y-2 bg-popover/90 text-xs backdrop-blur-xl"
        data-testid={`l1-vote-step-calls-${kind}-content`}
      >
        <ul className="space-y-1 font-mono">
          {calls.map((call) => (
            <li key={call}>{call}</li>
          ))}
        </ul>
        {note && <p className="text-muted-foreground">{note}</p>}
      </PopoverContent>
    </Popover>
  );
}

function Ready({
  vote,
  rows,
  running,
  support,
  supportLabel,
  onSupport,
  onVote,
  l2BlockTime,
  ctx,
}: {
  vote: ReadyVote | null;
  rows: RunRow[];
  running: boolean;
  support: number;
  supportLabel: string;
  onSupport: (value: number) => void;
  onVote: () => void;
  l2BlockTime: Date | null;
  ctx: CopyCtx;
}) {
  const shown: RunRow[] =
    rows.length > 0
      ? rows
      : vote
        ? voteSteps(vote).map((kind) => ({ kind, status: "todo" }))
        : [];
  const showCalls =
    env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO === "true";
  const signatures = shown.filter((r) => r.kind === "sign").length;
  const transactions = shown.length - signatures;
  const power = vote
    ? Number(formatUnits(vote.votingPower, 18)).toLocaleString()
    : null;

  return (
    <div className="space-y-4">
      {vote && power && (
        <p className="text-sm" data-testid="l1-vote-power">
          Voting power: <strong>{power} ARB</strong>
          <span className="text-muted-foreground">
            {" "}
            delegated on Arbitrum One at block {vote.l2Block.toLocaleString()}
            {l2BlockTime ? ` (${l2BlockTime.toLocaleDateString()})` : ""}
          </span>
        </p>
      )}

      <div className="flex gap-2" role="radiogroup" aria-label="Support">
        {SUPPORT.map((s) => (
          <Button
            key={s.value}
            type="button"
            role="radio"
            aria-checked={support === s.value}
            data-testid={`l1-vote-support-${s.label.toLowerCase()}`}
            variant={support === s.value ? "default" : "outline"}
            onClick={() => onSupport(s.value)}
            disabled={running}
          >
            {s.label}
          </Button>
        ))}
      </div>

      <div className="space-y-3 rounded-md border bg-muted/30 p-3">
        <p className="text-sm text-muted-foreground">
          {running
            ? "Follow the prompts in your wallet:"
            : "When you vote, your wallet will ask you to:"}
        </p>
        <ol className="text-sm" data-testid="l1-vote-steps">
          {shown.map((row, i) => {
            const copy = stepCopy(row.kind, vote, ctx);
            const active =
              row.status === "wallet" || row.status === "confirming";
            return (
              <li
                key={row.kind}
                data-kind={row.kind}
                data-status={row.status}
                className="relative flex items-start gap-3 pb-4 last:pb-0"
              >
                {i < shown.length - 1 && (
                  <span
                    aria-hidden
                    className="absolute left-3 top-7 bottom-1 w-px -translate-x-1/2 bg-border"
                  />
                )}
                <StepMarker
                  n={i + 1}
                  state={
                    row.status === "done" ? "done" : active ? "active" : "todo"
                  }
                />
                <span className="flex-1 space-y-0.5 pt-0.5">
                  <span
                    className={
                      row.status === "done"
                        ? "block text-muted-foreground"
                        : "block"
                    }
                  >
                    {copy.text}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {row.status === "wallet"
                      ? "Confirm in your wallet…"
                      : row.status === "confirming"
                        ? "Confirming on Ethereum…"
                        : copy.cost}
                  </span>
                  {row.tx && <TxLink hash={row.tx} chainId={ctx.chainId} />}
                </span>
                {showCalls && (
                  <StepCalls n={i + 1} kind={row.kind} vote={vote} />
                )}
              </li>
            );
          })}
        </ol>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          data-testid="l1-vote-submit"
          onClick={onVote}
          disabled={running || !vote}
        >
          {running ? "Voting…" : `Vote ${supportLabel}`}
        </Button>
        {!running && (
          <span
            data-testid="l1-vote-count"
            className="text-xs text-muted-foreground"
          >
            {signatures ? "1 signature and " : ""}
            {transactions} transaction{transactions === 1 ? "" : "s"}
          </span>
        )}
      </div>

      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">Why several steps?</summary>
        <p className="pt-2">
          Votes on Ethereum count Arbitrum One voting power as of the
          proposal&apos;s snapshot. Your delegate&apos;s power, and which
          Ethereum address votes for it, are proven to the governor with Merkle
          proofs of Arbitrum state that the contract checks itself. Proofs are
          recorded once per delegate per proposal. Linking this address to its
          delegate on Ethereum is needed once per address.
        </p>
      </details>
    </div>
  );
}
