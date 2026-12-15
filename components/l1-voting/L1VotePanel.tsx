"use client";

import { useAppKit } from "@reown/appkit/react";
import { useQuery } from "@tanstack/react-query";
import { Check, Info, Loader2 } from "lucide-react";
import Link from "next/link";
import {
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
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

import { AddressFormatToggle } from "@/components/l1-voting/AddressFormatToggle";
import {
  type Chain,
  ChainLogo,
  chainName,
} from "@/components/l1-voting/ChainLogo";
import { AddressName } from "@/components/l1-voting/registration/AddressName";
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
import { useAddressFormat } from "@/lib/address-format";
import { getErrorMessage, isUserRejectedError } from "@/lib/error-utils";
import { getAddressExplorerUrl } from "@/lib/explorer-utils";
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
  readCurrentVotes,
  readLaterVote,
  signsWithOwnKey,
  type VoteStepKind,
  voteSteps,
} from "@/lib/l1-voting/later-vote";
import { REGISTRATION_PATH, registrationHref } from "@/lib/l1-voting/pairing";
import {
  ARBITRUM_CONFIRMATION_DAYS,
  ARBITRUM_CONFIRMATION_WORST_DAYS,
  PAIRING_WINDOW_DAYS,
} from "@/lib/l1-voting/timing";
import type { PinnedDeployment } from "@/lib/l1-voting/trust";

const SUPPORT = [
  { value: 1, label: "For" },
  { value: 0, label: "Against" },
  { value: 2, label: "Abstain" },
] as const;

type ReadyVote = Extract<LaterVote, { status: "ready" }>;
type RowStatus = "todo" | "wallet" | "confirming" | "done" | "queued";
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

/**
 * A contract wallet (a Safe) took the transaction into its own queue: the hash it returns isn't
 * an Ethereum transaction, and the step runs only once its owners execute it.
 */
class QueuedInWalletError extends Error {
  /** False when nothing was sent: the step already waits there, or "Send again" found another due. */
  readonly sent: boolean;
  constructor(sent: boolean) {
    super(
      sent
        ? "Sent to the wallet's queue."
        : "Nothing sent to the wallet's queue."
    );
    this.name = "QueuedInWalletError";
    this.sent = sent;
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

/**
 * An address, short or in full as the page's address format says, linked to the block explorer of
 * the chain it's about: Etherscan for an Ethereum address, Arbiscan for an Arbitrum One delegate.
 * The local chains link there too (they have no explorer of their own), so those pages show
 * mainnet data, not the local state.
 */
function Addr({
  value,
  on,
  full: always,
}: {
  value: Address;
  on: "ethereum" | "arbitrum";
  /** Every character whatever the address format: where someone is about to act on it. */
  full?: boolean;
}) {
  const format = useAddressFormat();
  const full = always || format === "full";
  return (
    <a
      href={getAddressExplorerUrl(
        value,
        on === "ethereum" ? "ethereum" : "arb1"
      )}
      target="_blank"
      rel="noopener noreferrer"
      title={value}
      className={`font-mono underline underline-offset-2${full ? " break-all" : ""}`}
    >
      {full ? value : shortenAddress(value)}
    </a>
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
  // The vote as read when the run started: steps it does show their transaction, not "already".
  const [plan, setPlan] = useState<ReadyVote | null>(null);
  const [running, setRunning] = useState(false);
  const [voteTx, setVoteTx] = useState<Hex | null>(null);
  // A delegate opened a voter's signing link (see signLinkHref): as that delegate, this panel
  // signs and proves for the voter instead of voting. Cancelling dismisses the link.
  const search = useSyncExternalStore(
    noSubscription,
    () => window.location.search,
    () => ""
  );
  const signLink = useMemo(() => readSignLink(search), [search]);
  const [signLinkDismissed, setSignLinkDismissed] = useState(false);
  const activeSignLink = signLinkDismissed ? null : signLink;
  const authorizeFor: Address | null =
    activeSignLink &&
    address &&
    isAddressEqual(activeSignLink.delegate, address) &&
    !isAddressEqual(activeSignLink.voter, address)
      ? activeSignLink.voter
      : null;
  const [authorized, setAuthorized] = useState(false);
  // The delegate ticked that the link's voter is its own Ethereum wallet, or one it confirmed with
  // the owner. Signing waits for it; a link for another voter starts unticked.
  const [checkedVoter, setCheckedVoter] = useState<Address | null>(null);
  const voterChecked =
    !!authorizeFor &&
    !!checkedVoter &&
    isAddressEqual(checkedVoter, authorizeFor);
  // The step this panel sent to a contract wallet's queue, and the read it was built from. Keep
  // reading until it runs; meanwhile Continue doesn't send it again, only "Send again" does.
  const [queuedStep, setQueuedStep] = useState<{
    kind: VoteStepKind;
    from: ReadyVote | null;
  } | null>(null);
  const queued = queuedStep !== null;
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
  // The Change box is open on something that isn't an address: the reads stay on the fallback
  // delegate, so the vote waits instead of going out with votes the voter didn't pick.
  const typedInvalid =
    choosingDelegate &&
    !linkedDelegate &&
    delegateInput !== "" &&
    !typedDelegate;
  // The voter opened its own signing link (a reload, or a new tab): the link's delegate is its
  // choice until it pairs on Ethereum. Only a preselection; the reads decide what is offered.
  const signLinkDelegate =
    activeSignLink &&
    address &&
    isAddressEqual(activeSignLink.voter, address) &&
    !isAddressEqual(activeSignLink.delegate, address)
      ? activeSignLink.delegate
      : null;
  const forDelegate: Address | null = authorizeFor
    ? (address ?? null)
    : claimStatus !== "success"
      ? null
      : (linkedDelegate ??
        typedDelegate ??
        signLinkDelegate ??
        address ??
        null);
  // Authorizing, the connected EOA delegate proves for another Ethereum address.
  const voter: Address | undefined = authorizeFor ?? address;
  // A step queued, and the rows shown, for one delegate and voter say nothing about another pair:
  // a new pair starts with none.
  const runFor = forDelegate && voter ? `${forDelegate}:${voter}` : null;
  const [runShownFor, setRunShownFor] = useState(runFor);
  if (runFor && runFor !== runShownFor) {
    setRunShownFor(runFor);
    setQueuedStep(null);
    setRows([]);
    setPlan(null);
  }
  // Both sides of the pairing, read now: for a linked delegate, on Arbitrum One it has to name
  // this address too (or sign for it); before the snapshot locks, what voting will need.
  const {
    data: pairing,
    isLoading: pairingLoading,
    error: pairingError,
    refetch: refetchPairing,
  } = useL1Pairing({
    l1,
    l2,
    deployment,
    arbitrum: forDelegate,
    ethereum: voter,
  });
  const ownVotes =
    !authorizeFor &&
    !!forDelegate &&
    !!voter &&
    isAddressEqual(forDelegate, voter);
  // Voting with this address's own votes, where on Arbitrum One it's a contract (a Safe) that
  // doesn't name itself.
  const arbitrumContract =
    ownVotes &&
    !!pairing &&
    !pairing.arbitrumSigns &&
    !(pairing.arbitrumNames && isAddressEqual(pairing.arbitrumNames, voter));
  // Until the pairing read answers, that is unknown: a contract's pairing blocker waits for it
  // instead of asking this address to name itself.
  const ownPairingUnknown = ownVotes && !pairing;
  // A contract on Ethereum (a Safe, not an EIP-7702 account) queues each transaction for its
  // owners instead of sending it, so the run sends one step and waits for the chain.
  // Unknown until it settles: the vote button waits, and a failed read is shown, not guessed.
  const {
    data: voterIsContract,
    status: codeStatus,
    error: codeError,
    refetch: refetchCode,
  } = useQuery({
    queryKey: ["l1-voting", "l1-code", chainId, address],
    queryFn: async () =>
      !signsWithOwnKey(await l1!.getCode({ address: address! })),
    enabled: !!l1 && !!address,
    staleTime: Infinity,
  });
  // That contract has no code on Ethereum: a Safe lives on one chain, so its owners don't control
  // this address there, and its votes go through the Ethereum wallet it names instead. A contract
  // on both chains gets the usual header. Until the code read settles, neither is shown.
  const arbitrumContractSelf =
    arbitrumContract && codeStatus === "success" && !voterIsContract;
  const arbitrumContractUnknown = arbitrumContract && codeStatus !== "success";
  // Not known to be a contract on Ethereum too: nothing tells it to pair with itself.
  const maybeArbitrumOnly = arbitrumContractSelf || arbitrumContractUnknown;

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

  const read = (delegate: Address, l1Voter: Address) =>
    readLaterVote(
      { l1: l1!, l2: l2!, deployment: deployment! },
      { proposalId: BigInt(proposalId), delegate, l1Voter }
    );
  const ready =
    !!l1 &&
    !!l2 &&
    !!deployment &&
    !!address &&
    !!voter &&
    !!forDelegate &&
    !stopReason;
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
      voter,
      l2Url,
    ],
    queryFn: () => read(forDelegate!, voter!),
    enabled: ready && !running,
    // A ready vote with proofs still to build read them from an archive node; polling would repeat
    // those reads every time. The run reads everything again before it sends, so stop here,
    // unless a step waits in a contract wallet's queue: then the chain says when it ran.
    // Waiting on the delegate's signature (signing link), the chain says when it's done too.
    // A blocker that reading again can't change stops it as well (see blockerIsFinal).
    refetchInterval: (query) => {
      const data = query.state.data;
      if (running) return false;
      if (data?.status === "blocked" && blockerIsFinal(data.blocker))
        return false;
      if (queued) return 15_000;
      if (
        data?.status === "ready" &&
        data.signer &&
        address &&
        !isAddressEqual(data.signer, address)
      )
        return 15_000;
      return data?.status === "ready" && data.proofCalls.length > 0
        ? false
        : 15_000;
    },
    retry: 1,
  });

  // The delegate's power at the snapshot, once the read knows it: on a ready vote, and on a
  // contract delegate's NEEDS_L2_CLAIM read, where only the wallet it named then (if any) can use it.
  const snapshotPower: SnapshotPowerValue | null =
    vote?.status === "ready"
      ? { votingPower: vote.votingPower, l2Block: vote.l2Block }
      : vote?.status === "blocked" && vote.blocker.code === "NEEDS_L2_CLAIM"
        ? {
            votingPower: vote.blocker.votingPower,
            l2Block: vote.blocker.l2Block,
            onlyFrom: vote.blocker.claimed,
          }
        : null;
  // Before the first vote there is no snapshot block to read: show the delegate's power now, as a
  // preview. A failed read only leaves the preview out.
  const beforeFirstVote =
    vote?.status === "blocked" &&
    (vote.blocker.code === "NOT_STARTED" || vote.blocker.code === "NOT_LOCKED");
  const { data: powerNow } = useQuery({
    queryKey: ["l1-voting", "votes-now", chainId, forDelegate, l2Url],
    queryFn: () =>
      readCurrentVotes(
        { l1: l1!, l2: l2!, deployment: deployment! },
        forDelegate!
      ),
    enabled:
      beforeFirstVote &&
      !!l1 &&
      !!l2 &&
      !!deployment &&
      !!forDelegate &&
      !stopReason,
    staleTime: 60_000,
    // Delegations can move while the panel is open. Off once the snapshot's power shows.
    refetchInterval: 60_000,
    retry: 1,
  });

  // The snapshot's Arbitrum block, dated, for the voting power line.
  const l2Block = snapshotPower?.l2Block ?? null;
  const { data: l2BlockTime } = useQuery({
    queryKey: ["l1-voting", "l2-block-time", l2Block?.toString()],
    queryFn: async () =>
      new Date(
        Number((await l2!.getBlock({ blockNumber: l2Block! })).timestamp) * 1000
      ),
    enabled: !!l2 && l2Block !== null,
    staleTime: Infinity,
  });

  /** `resend`: send again the step that waits in a contract wallet's queue, and nothing else. */
  async function runVote(resend = false) {
    if (!address || !voter || !forDelegate || !l1 || !l2 || !deployment) return;
    if (voterIsContract === undefined) return;
    const delegate = forDelegate;
    // Proving for another address stops before pairing and voting, which only it can do.
    const authorizing = !!authorizeFor;
    // A contract wallet queues each step; the run sends one and then waits for the chain.
    const queues = !!voterIsContract;
    setRunning(true);
    setVoteTx(null);
    // The step being sent now, for a contract wallet's queue.
    let sending: { kind: VoteStepKind; from: ReadyVote | null } | null = null;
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
        const next = await read(delegate, voter);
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
      if (queues) {
        // Continue never sends a step that waits in the queue; "Send again" sends only that one.
        const waiting = !!queuedStep && queuedStep.kind === sending?.kind;
        if (waiting !== resend) throw new QueuedInWalletError(false);
        // A Safe answers with its own safeTxHash: nothing to wait on here.
        live();
        await send();
        throw new QueuedInWalletError(true);
      }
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
            voter,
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
        if (
          isUserRejectedError(error) ||
          error instanceof RunCancelledError ||
          error instanceof QueuedInWalletError
        )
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
      if (v.status === "ready") {
        setPlan(v);
        setRows(voteSteps(v).map((kind) => ({ kind, status: "todo" })));
      }
      for (let round = 0; ; round++) {
        if (v.status === "blocked")
          throw new VoteBlockedError(
            blockerCopy(v.blocker, {
              chainId,
              head: v.head,
              delegate,
              voter,
              connected: address,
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
          // Only the delegate's own key can sign (claimL1AddressBySig recovers it), and only
          // with ECDSA: a contract wallet's signature would revert.
          if (!v.signer || !isAddressEqual(v.signer, address) || queues)
            throw new VoteBlockedError(
              `${shortenAddress(delegate)} has to sign for ${shortenAddress(voter)} on this proposal. Send ${shortenAddress(delegate)} the signing link from this panel.`
            );
          setRow("sign", "wallet");
          live();
          // Built here from the pinned mirror, the locked assertion and the voting address.
          const value = await signTypedDataAsync({
            ...claimTypedData(
              deployment.l1ChainId,
              deployment.stateMirror,
              v.assertionHash,
              voter
            ),
            account: address,
          });
          signed.current = { assertionHash: v.assertionHash, value };
          setRow("sign", "done");
          live();
        }
        const proofs = proofsFor(v);
        if (proofs) {
          sending = { kind: "proofs", from: v };
          await step("proofs", proofs, (again) => proofsFor(again) !== null);
          v = await fresh();
          continue;
        }
        if (authorizing) break;
        if (v.l1Claim) {
          sending = { kind: "claim", from: v };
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

      if (authorizing) {
        setAuthorized(true);
        toast.success(
          `${shortenAddress(voter)} can now vote with these votes on this proposal`
        );
        return;
      }

      // The pinned governor, this page's proposal, the voter's choice.
      const args = [BigInt(proposalId), support] as const;
      sending = { kind: "vote", from: v.status === "ready" ? v : null };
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
      if (error instanceof QueuedInWalletError) {
        // The step shows as queued until the chain says it ran; the next click goes on from there.
        // Without the run's plan the rows follow the polled reads, so a step that ran shows done.
        const waitingKind = error.sent ? sending?.kind : queuedStep?.kind;
        setPlan(null);
        setRows((current) =>
          current.map((r) =>
            r.status === "wallet"
              ? { ...r, status: r.kind === waitingKind ? "queued" : "todo" }
              : r
          )
        );
        if (error.sent) setQueuedStep(sending);
        else
          toast.info(
            resend
              ? "The queued step already ran. Continue with the next step."
              : "The queued step hasn't run yet. Once its owners execute it, continue with the next step.",
            { id: "l1-vote" }
          );
        return;
      }
      // What is left is re-read from the chain; the next run starts from that.
      setRows([]);
      setPlan(null);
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
  const ctx: CopyCtx = {
    chainId,
    head: vote?.head ?? BigInt(0),
    delegate: forDelegate ?? address,
    voter: voter ?? address,
    connected: address,
  };
  const pairingNow: PairingNow | null = pairing
    ? {
        arbitrumNames: pairing.arbitrumNames,
        arbitrumSigns: pairing.arbitrumSigns,
      }
    : null;
  const ready_ = vote?.status === "ready" ? vote : null;
  const powerNote = ready_
    ? ` (${Number(formatUnits(ready_.votingPower, 18)).toLocaleString()} ARB)`
    : "";
  // The queued step is still to run, as the chain reads now.
  const queuedWaiting =
    !!queuedStep && !!ready_ && voteSteps(ready_).includes(queuedStep.kind);
  // The delegate's part of a signing link is on chain: this run did it, or the read says so.
  const authorizeDone =
    !!authorizeFor &&
    (authorized || (!!ready_?.votesProven && ready_.addressProven));
  // The link's voter has voted: every step of the link is behind it.
  const linkVoted =
    !!authorizeFor &&
    vote?.status === "blocked" &&
    vote.blocker.code === "ALREADY_VOTED";
  // Before the delegate signs: the Ethereum address it names on Arbitrum One now, when that isn't
  // the link's. Unknown (read pending or failed) shows nothing.
  const signingOverrides =
    authorizeFor &&
    !authorizeDone &&
    pairing?.arbitrumNames &&
    !isAddressEqual(pairing.arbitrumNames, authorizeFor)
      ? pairing.arbitrumNames
      : null;
  // The delegate's signature is needed, and this wallet can't give it.
  const needsOtherSigner =
    !!ready_?.signer && !isAddressEqual(ready_.signer, address);
  const contractCantSign =
    !!ready_?.signer &&
    isAddressEqual(ready_.signer, address) &&
    !!voterIsContract;
  // Power is shown until the vote is sent (or, signing for another address, until that's done).
  const showPower =
    !!forDelegate &&
    !stopReason &&
    !voteTx &&
    !authorizeDone &&
    claimStatus !== "error";
  const shownPower: ShownPower | null = !showPower
    ? null
    : snapshotPower
      ? { kind: "snapshot", ...snapshotPower, l2BlockTime: l2BlockTime ?? null }
      : beforeFirstVote && powerNow != null
        ? { kind: "now", votingPower: powerNow }
        : null;
  // Who votes with what, and with how much. A delegate signing for another address sees only the
  // power line: the votes are its own.
  const showsHeader =
    !!forDelegate &&
    !stopReason &&
    !authorizeFor &&
    !arbitrumContractSelf &&
    !arbitrumContractUnknown &&
    !(ownVotes && pairingLoading);
  const codeReadError = codeStatus === "error" && (
    <div data-testid="l1-vote-code-error" className="space-y-2">
      <p className="text-sm text-destructive">
        Couldn&apos;t read whether this address is a contract on Ethereum:{" "}
        {codeError.message}
      </p>
      <Button variant="outline" onClick={() => void refetchCode()}>
        Try again
      </Button>
    </div>
  );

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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Vote on Ethereum</h3>
        <AddressFormatToggle />
      </div>

      {forDelegate && !stopReason && authorizeFor && (
        <div data-testid="l1-vote-authorize-as" className="space-y-2 text-sm">
          <p className="font-medium">
            Let <Addr value={authorizeFor} on="ethereum" full /> vote with your
            voting power{powerNote} on this proposal
          </p>
          <SigningLinkSteps
            me="delegate"
            delegate={address}
            voter={authorizeFor}
            at={linkVoted ? 4 : authorizeDone ? 3 : 2}
            namesNow={linkVoted ? null : signingOverrides}
          />
          {!authorizeDone && !linkVoted && (
            <div
              data-testid="l1-vote-authorize-check"
              className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2"
            >
              <p>
                Only sign if <Addr value={authorizeFor} on="ethereum" full /> is
                your own Ethereum wallet, or you confirmed it with its owner
                yourself. Being sent this link doesn&apos;t show who controls
                it.
              </p>
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="checkbox"
                  data-testid="l1-vote-authorize-confirm"
                  checked={voterChecked}
                  disabled={running}
                  onChange={(e) =>
                    setCheckedVoter(e.target.checked ? authorizeFor : null)
                  }
                  className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]"
                />
                <span>
                  It&apos;s my Ethereum wallet, or I confirmed it with its owner
                </span>
              </label>
            </div>
          )}
          {!running && (
            <button
              type="button"
              data-testid="l1-vote-authorize-cancel"
              className="text-xs text-muted-foreground underline"
              onClick={() => {
                setSignLinkDismissed(true);
                setAuthorized(false);
                setRows([]);
                setPlan(null);
              }}
            >
              Cancel
            </button>
          )}
        </div>
      )}

      {arbitrumContractSelf && forDelegate && !stopReason && (
        <ArbitrumContractSelf
          address={forDelegate}
          names={pairing?.arbitrumNames ?? null}
          atSnapshot={
            vote?.status === "blocked" && vote.blocker.code === "NEEDS_L2_CLAIM"
              ? { claimed: vote.blocker.claimed }
              : vote?.status === "blocked" &&
                  vote.blocker.code === "OTHER_L1_ADDRESS"
                ? { claimed: vote.blocker.registered }
                : null
          }
          noVote={
            vote?.status === "blocked" &&
            (vote.blocker.code === "CLOSED" ||
              vote.blocker.code === "NO_VOTING_POWER")
          }
          power={shownPower}
        />
      )}

      {activeSignLink && !authorizeFor && !stopReason && (
        <p
          data-testid="l1-vote-sign-link-other"
          className="rounded-md border bg-muted/30 px-3 py-2 text-sm"
        >
          {isAddressEqual(activeSignLink.voter, address) ? (
            <>
              This is the link for{" "}
              <Addr value={activeSignLink.delegate} on="arbitrum" /> to sign for
              this address. Send it to them; once they have, this panel shows
              your remaining steps.
            </>
          ) : (
            <>
              This link asks{" "}
              <Addr value={activeSignLink.delegate} on="arbitrum" /> to let{" "}
              <Addr value={activeSignLink.voter} on="ethereum" /> vote with its
              votes on this proposal. Connect{" "}
              <Addr value={activeSignLink.delegate} on="arbitrum" /> to sign.
            </>
          )}
        </p>
      )}

      {showsHeader && forDelegate && (
        <VotingAs
          voter={address}
          delegate={forDelegate}
          power={shownPower}
          linked={!!linkedDelegate}
          brokenLink={
            pairing?.status === "broken"
              ? { names: pairing.arbitrumNames, signs: pairing.arbitrumSigns }
              : null
          }
          signsPerProposal={pairing?.status === "signing"}
          open={choosingDelegate}
          disabled={running}
          input={delegateInput}
          suggested={suggested}
          suggestedPowers={suggestedPowers}
          onToggle={() => setChoosingDelegate((o) => !o)}
          onInput={setDelegateInput}
          onPick={(delegate) => {
            setDelegateInput(delegate);
            setChoosingDelegate(false);
          }}
        />
      )}

      {authorizeFor && shownPower && (
        <div className="space-y-1 text-sm">
          <p>
            Your voting power: <PowerAmount power={shownPower} />
          </p>
          <p className="text-xs text-muted-foreground">
            <PowerDetail power={shownPower} />
          </p>
        </div>
      )}

      {stopReason ? (
        <p data-testid="l1-vote-stopped" className="text-sm text-destructive">
          {stopReason}
        </p>
      ) : authorizeDone && authorizeFor ? (
        <div data-testid="l1-vote-authorized" className="space-y-1 text-sm">
          <p className="font-medium text-green-700 dark:text-green-400">
            Done. <Addr value={authorizeFor} on="ethereum" /> can now vote with
            your voting power{powerNote} on this proposal.
          </p>
          <p className="text-muted-foreground">
            Tell <Addr value={authorizeFor} on="ethereum" /> to open this
            proposal from this same signing link: its panel then shows step 3,
            pairing (once) and voting, ready to go.
          </p>
        </div>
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
      ) : vote.status === "blocked" &&
        vote.blocker.code === "NEEDS_L2_CLAIM" &&
        vote.blocker.delegateIsContract &&
        ownPairingUnknown ? (
        pairingError ? (
          <div data-testid="l1-vote-pairing-error" className="space-y-2">
            <p className="text-sm text-destructive">
              Couldn&apos;t read this address&apos;s pairing on Arbitrum One:{" "}
              {pairingError.message}
            </p>
            <Button variant="outline" onClick={() => void refetchPairing()}>
              Try again
            </Button>
          </div>
        ) : (
          <p
            data-testid="l1-vote-pairing-loading"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <Loader2 className="h-4 w-4 animate-spin" /> Checking this address
            on Arbitrum One…
          </p>
        )
      ) : arbitrumContractUnknown && codeReadError && !running ? (
        // Until the read settles, this contract may not exist on Ethereum: no blocker, which would
        // ask it to pair with itself.
        codeReadError
      ) : vote.status === "blocked" &&
        vote.blocker.code === "NEEDS_L2_CLAIM" &&
        maybeArbitrumOnly ? null : vote.status === "blocked" && !running ? (
        <Blocked
          blocker={vote.blocker}
          ctx={ctx}
          // Its readiness copy is about pairing this address, which can't vote from here, or may
          // not (the Ethereum code read hasn't settled).
          pairing={maybeArbitrumOnly ? null : pairingNow}
          contractOnEthereum={codeStatus === "success" && !!voterIsContract}
          onOpenRpcSettings={() => openSettings("rpc")}
        />
      ) : needsOtherSigner && !running ? (
        <NeedsDelegateSignature
          ctx={ctx}
          namedSince={
            !!pairing?.arbitrumNames &&
            isAddressEqual(pairing.arbitrumNames, ctx.voter)
          }
        />
      ) : codeReadError && !running ? (
        codeReadError
      ) : contractCantSign && !running ? (
        <div
          data-testid="l1-vote-contract-cant-sign"
          className="space-y-2 text-sm"
        >
          <p className="font-medium">This address can&apos;t sign for itself</p>
          <p className="text-muted-foreground">
            It&apos;s a contract on Ethereum, and the signature has to come from
            a private key. Pair it on Arbitrum One instead. A pairing takes{" "}
            {PAIRING_WAIT} to count on Ethereum, so it applies to later
            proposals, not this one.
          </p>
          <Button asChild size="sm" variant="outline">
            <Link
              href={registrationHref({
                arbitrum: ctx.delegate,
                ethereum: ctx.voter,
              })}
            >
              Pair on Arbitrum One
            </Link>
          </Button>
        </div>
      ) : (
        <Ready
          vote={vote.status === "ready" ? vote : null}
          plan={plan}
          rows={rows}
          running={running}
          authorize={!!authorizeFor}
          authorizeChecked={voterChecked}
          codePending={codeStatus !== "success"}
          inputInvalid={typedInvalid}
          queued={queued}
          queuedPlan={queuedWaiting ? (queuedStep?.from ?? null) : null}
          onResend={queuedWaiting ? () => void runVote(true) : undefined}
          support={support}
          supportLabel={supportLabel}
          onSupport={setSupport}
          onVote={() => void runVote()}
          ctx={ctx}
        />
      )}
    </div>
  );
}

/**
 * Who votes with what, as two labelled rows: the Ethereum wallet that votes, and the Arbitrum One
 * address whose voting power it uses, with that power once read. The connected wallet shows as a
 * "Connected wallet" pill, as on the registration page. `action` sits at the end of the second row.
 */
function VoteRoute({
  voter,
  delegate,
  power,
  action,
  noVoter = "None yet",
}: {
  /** Null: no Ethereum wallet is named yet. */
  voter: Address | null;
  delegate: Address;
  power: ShownPower | null;
  action?: ReactNode;
  /** Shown in place of a null `voter`. */
  noVoter?: string;
}) {
  const label = "w-28 shrink-0 text-xs text-muted-foreground";
  return (
    <dl
      className="space-y-1"
      data-testid="l1-vote-as-route"
      data-same={voter && isAddressEqual(voter, delegate) ? "true" : undefined}
    >
      <div className="flex gap-x-2">
        <dt className={label}>Voting wallet</dt>
        <dd className="flex flex-wrap items-center gap-x-2">
          <ChainTag chain="ethereum" />
          {voter ? (
            <AddressName address={voter} on="ethereum" />
          ) : (
            <span className="text-muted-foreground">{noVoter}</span>
          )}
        </dd>
      </div>
      <div className="flex gap-x-2">
        <dt className={label}>Voting power from</dt>
        <dd className="min-w-0 flex-1 space-y-0.5">
          <span className="flex flex-wrap items-center gap-x-2">
            <ChainTag chain="arbitrum" />
            <AddressName address={delegate} on="arbitrum" />
            {power && (
              <>
                <span aria-hidden className="text-muted-foreground">
                  ·
                </span>
                <PowerAmount power={power} />
              </>
            )}
            {action}
          </span>
          {power && (
            <span className="block text-xs text-muted-foreground">
              <PowerDetail power={power} voter={voter} />
            </span>
          )}
        </dd>
      </div>
    </dl>
  );
}

/**
 * The connected address is a contract wallet (a Safe) on Arbitrum One. It exists only there, so
 * it can't vote from this address on Ethereum: the wallet it names on Arbitrum One votes for it.
 * Same rows as any voter, with that wallet as the voting wallet, and what to do under them.
 */
function ArbitrumContractSelf({
  address,
  names,
  atSnapshot,
  noVote,
  power,
}: {
  address: Address;
  /** The Ethereum address it names on Arbitrum One now. */
  names: Address | null;
  /** Once the snapshot is locked: the Ethereum address it named there, if any. */
  atSnapshot: { claimed: Address | null } | null;
  /** No wallet can vote with it on this proposal (closed, or no voting power): nothing to do. */
  noVote: boolean;
  power: ShownPower | null;
}) {
  // No query: for a connected contract the page leaves the Ethereum side empty.
  const pairHref = REGISTRATION_PATH;
  // On a locked proposal the wallet named at the snapshot votes; one named since counts later.
  const voting = atSnapshot ? atSnapshot.claimed : names;
  const namedSince =
    atSnapshot && names && !(voting && isAddressEqual(voting, names))
      ? names
      : null;
  const since = namedSince && (
    <p
      data-testid="l1-vote-arbitrum-contract-since"
      className="text-xs text-muted-foreground"
    >
      It names <Addr value={namedSince} on="ethereum" /> now. That pairing came
      too late for this proposal&apos;s snapshot, so it applies to later
      proposals, not this one.
    </p>
  );
  return (
    <div data-testid="l1-vote-arbitrum-contract" className="space-y-2 text-sm">
      <VoteRoute
        voter={voting}
        noVoter={
          atSnapshot ? "None in time for this proposal's snapshot" : undefined
        }
        delegate={address}
        power={power}
        action={
          names && (
            <Link
              href={pairHref}
              data-testid="l1-vote-arbitrum-contract-pair"
              className="text-xs text-muted-foreground underline"
            >
              Change pairing
            </Link>
          )
        }
      />
      {noVote ? null : voting ? (
        <div className="space-y-1 rounded-md border bg-muted/30 px-3 py-2">
          <p className="font-medium">
            Connect <Addr value={voting} on="ethereum" /> to vote
          </p>
          <p className="text-xs text-muted-foreground">
            A contract wallet like a Safe exists only on Arbitrum One, so its
            votes are cast from the Ethereum wallet it names. A change takes{" "}
            {PAIRING_WAIT} to count.
          </p>
          {since}
        </div>
      ) : atSnapshot ? (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
          <p className="font-medium">
            No Ethereum wallet was paired in time for this proposal&apos;s
            snapshot
          </p>
          <p className="text-xs text-muted-foreground">
            A contract wallet like a Safe exists only on Arbitrum One, so it
            votes through an Ethereum wallet it names there.
            {!names &&
              ` A pairing takes ${PAIRING_WAIT} to count on Ethereum, so one made now applies to later proposals.`}
          </p>
          {since}
          {!names && (
            <Button asChild size="sm" variant="outline">
              <Link
                href={pairHref}
                data-testid="l1-vote-arbitrum-contract-pair"
              >
                Pair on Arbitrum One
              </Link>
            </Button>
          )}
        </div>
      ) : (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
          <p className="font-medium">Name an Ethereum wallet to vote</p>
          <p className="text-xs text-muted-foreground">
            A contract wallet like a Safe exists only on Arbitrum One, so it
            votes through an Ethereum wallet it names there. Pairing takes{" "}
            {PAIRING_WAIT} to count.
          </p>
          <Button asChild size="sm" variant="outline">
            <Link href={pairHref} data-testid="l1-vote-arbitrum-contract-pair">
              Pair on Arbitrum One
            </Link>
          </Button>
        </div>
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
                The indexer says <Addr value={d} on="arbitrum" full /> named
                this address as its Ethereum address.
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
  power,
  linked,
  brokenLink,
  signsPerProposal,
  open,
  disabled,
  input,
  suggested,
  suggestedPowers,
  onToggle,
  onInput,
  onPick,
}: {
  voter: Address;
  delegate: Address;
  /** The delegate's voting power, once read. */
  power: ShownPower | null;
  /** This address already names the delegate on Ethereum: changing it is the pairing page's job. */
  linked: boolean;
  /**
   * Linked on Ethereum, but on Arbitrum One the delegate doesn't name this address. An EOA
   * delegate (`signs`) can still sign for it on each proposal.
   */
  brokenLink: { names: Address | null; signs: boolean } | null;
  /**
   * Linked on Ethereum to an EOA delegate that names nobody on Arbitrum One: it signs for this
   * address on each proposal (the signing link). Supported, not broken.
   */
  signsPerProposal: boolean;
  /** The "Change" box is open. */
  open: boolean;
  disabled: boolean;
  input: string;
  suggested: Address[];
  /** Arbitrum One voting power by suggested address, where it could be read. */
  suggestedPowers: ReadonlyMap<Address, bigint> | undefined;
  onToggle: () => void;
  onInput: (value: string) => void;
  onPick: (delegate: Address) => void;
}) {
  const self = isAddressEqual(voter, delegate);
  const others = linked
    ? []
    : suggested.filter((d) => !isAddressEqual(d, delegate));
  const invalid = open && input !== "" && !isAddress(input);
  // 40 hex characters whose mixed case fails the checksum: a typo, or a letter in the wrong case.
  const badChecksum = invalid && isAddress(input, { strict: false });

  return (
    <div
      className="space-y-2 text-sm"
      data-testid="l1-vote-as"
      data-linked={linked ? (brokenLink ? "broken" : "true") : undefined}
    >
      <VoteRoute
        voter={voter}
        delegate={delegate}
        power={power}
        action={
          linked ? (
            !brokenLink &&
            !signsPerProposal && (
              <Link
                href={registrationHref({ arbitrum: delegate, ethereum: voter })}
                data-testid="l1-vote-change-delegate"
                className="text-xs text-muted-foreground underline"
              >
                Change pairing
              </Link>
            )
          ) : (
            <button
              type="button"
              data-testid="l1-vote-change"
              aria-expanded={open}
              className="text-xs text-muted-foreground underline"
              onClick={onToggle}
              disabled={disabled}
            >
              {open ? "Close" : "Change"}
            </button>
          )
        }
      />

      {linked && brokenLink && (
        <div
          data-testid="l1-vote-link-broken"
          className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2"
        >
          <p className="font-medium">Your address pairing is broken</p>
          <p className="text-xs text-muted-foreground">
            On Ethereum this address is paired with{" "}
            <Addr value={delegate} on="arbitrum" />, but on Arbitrum One{" "}
            <Addr value={delegate} on="arbitrum" />{" "}
            {brokenLink.names ? (
              <>
                names <Addr value={brokenLink.names} on="ethereum" /> as its
                Ethereum address
              </>
            ) : (
              "hasn't named this address as its Ethereum address"
            )}
            .{" "}
            {brokenLink.signs ? (
              <>
                Until both sides name each other again,{" "}
                <Addr value={delegate} on="arbitrum" /> has to sign for this
                address on each proposal.
              </>
            ) : (
              <>
                Votes from this address won&apos;t count on new proposals until
                both sides name each other again.
              </>
            )}{" "}
            A new pairing takes {PAIRING_WAIT} to count on Ethereum.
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
      )}

      {linked && signsPerProposal && (
        <div
          data-testid="l1-vote-link-signing"
          className="space-y-1 rounded-md border bg-muted/30 px-3 py-2 text-xs"
        >
          <p className="text-sm font-medium">
            <Addr value={delegate} on="arbitrum" /> signs for this address on
            each proposal
          </p>
          <p className="text-muted-foreground">
            <Addr value={delegate} on="arbitrum" /> hasn&apos;t named this
            address on Arbitrum One, so on each proposal you send it a signing
            link from this panel, it signs, and then you vote. To stop needing
            that, <Addr value={delegate} on="arbitrum" /> names this address on
            Arbitrum One. That takes {PAIRING_WAIT} to count on Ethereum.{" "}
            <Link
              href={registrationHref({ arbitrum: delegate, ethereum: voter })}
              className="underline"
            >
              Pair on Arbitrum One
            </Link>
          </p>
        </div>
      )}

      <SuggestedDelegates
        suggested={others}
        powers={suggestedPowers}
        disabled={disabled}
        onPick={onPick}
      />

      {open && !linked && (
        <div
          data-testid="l1-vote-options"
          className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs"
        >
          <label className="block space-y-1">
            <span className="text-muted-foreground">
              An Arbitrum One address that named this wallet as its Ethereum
              address, for example your Safe
            </span>
            <input
              data-testid="l1-vote-delegate-input"
              className="w-full rounded border bg-background p-2 font-mono text-sm"
              placeholder="0x…"
              value={input}
              disabled={disabled}
              aria-invalid={invalid}
              onChange={(e) => onInput(e.target.value.trim())}
            />
            {invalid && (
              <span
                data-testid="l1-vote-delegate-invalid"
                className="block text-destructive"
              >
                {badChecksum
                  ? "This address doesn't match its checksum. Check it for a typo."
                  : "Enter a full address: 0x followed by 40 hex characters."}
              </span>
            )}
          </label>
          {!self && (
            <button
              type="button"
              data-testid="l1-vote-use-own"
              className="block text-left text-muted-foreground underline"
              onClick={() => onPick(voter)}
              disabled={disabled}
            >
              Use this address&apos;s own votes instead
            </button>
          )}
          <p className="text-muted-foreground">
            Not paired yet? Pairing starts on Arbitrum One and takes{" "}
            {PAIRING_WAIT} to count on Ethereum.{" "}
            <Link
              href={REGISTRATION_PATH}
              data-testid="l1-vote-start-pairing"
              className="underline"
            >
              Pair your addresses
            </Link>
          </p>
        </div>
      )}
    </div>
  );
}

/** A chain's logo and name, in front of an address on that chain. */
function ChainTag({ chain }: { chain: Chain }) {
  return (
    <span
      data-chain={chain}
      className="inline-flex items-center gap-1 text-xs text-muted-foreground"
    >
      <ChainLogo chain={chain} />
      {chainName(chain)}
    </span>
  );
}

const noSubscription = () => () => {};

/** Query parameters of the link a voter sends its EOA delegate to sign for it on a proposal. */
const SIGN_FOR_PARAM = "l1SignFor";
const SIGN_DELEGATE_PARAM = "l1Delegate";

function readSignLink(
  search: string
): { voter: Address; delegate: Address } | null {
  const query = new URLSearchParams(search);
  const voter = query.get(SIGN_FOR_PARAM);
  const delegate = query.get(SIGN_DELEGATE_PARAM);
  return voter && delegate && isAddress(voter) && isAddress(delegate)
    ? { voter: getAddress(voter), delegate: getAddress(delegate) }
    : null;
}

/** This page, with the parameters that open signing for `voter` when `delegate` connects. */
export function signLinkHref(
  location: Pick<Location, "origin" | "pathname" | "search">,
  delegate: Address,
  voter: Address
): string {
  const query = new URLSearchParams(location.search);
  query.set(SIGN_FOR_PARAM, voter);
  query.set(SIGN_DELEGATE_PARAM, delegate);
  return `${location.origin}${location.pathname}?${query.toString()}`;
}

type CopyCtx = {
  chainId: number;
  head: bigint;
  delegate: Address;
  /** The Ethereum address the vote is for: the connected one, or (authorizing) another. */
  voter: Address;
  /** The connected wallet. */
  connected: Address;
};

const short = (a: Address) => shortenAddress(a);
/** How long a pairing made on Arbitrum One takes to count on Ethereum. */
const PAIRING_WAIT = `about ${ARBITRUM_CONFIRMATION_DAYS} days`;
const named = (a: Address, ctx: CopyCtx) =>
  isAddressEqual(a, ctx.connected) ? "this address" : short(a);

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
    case "ALREADY_VOTED": {
      const self = isAddressEqual(ctx.voter, ctx.connected);
      return {
        title: self ? "You've voted" : "Already voted",
        body: self
          ? "This address has already voted on this proposal."
          : `${short(ctx.voter)} has already voted on this proposal.`,
      };
    }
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
      const voter = named(ctx.voter, ctx);
      const namedSince =
        !!blocker.claimedNow &&
        isAddressEqual(blocker.claimedNow, ctx.voter) &&
        !(blocker.claimed && isAddressEqual(blocker.claimed, ctx.voter));
      if (namedSince)
        return {
          title: "Paired after this proposal's snapshot",
          body: `On Arbitrum One, ${short(ctx.delegate)} named ${voter} as its Ethereum address after this proposal's snapshot. The pairing counts from the next proposal, not this one.`,
        };
      const why = blocker.delegateIsContract
        ? `${short(ctx.delegate)} is a contract, so it can't sign for ${voter}. On Arbitrum One it has to name ${voter} as its Ethereum address.`
        : blocker.claimed
          ? `On Arbitrum One, ${short(ctx.delegate)} names ${short(blocker.claimed)} as its Ethereum address, not ${voter}.`
          : `On Arbitrum One, ${short(ctx.delegate)} hasn't named ${voter} as its Ethereum address.`;
      return {
        title: "Finish pairing your addresses first",
        body: `${why} Only a pairing Ethereum could see by this proposal's snapshot counts for it. A pairing takes ${PAIRING_WAIT} to count on Ethereum, so one made now applies to later proposals.`,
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

/**
 * A blocker whose reads are all pinned to the proposal's snapshot, or a vote already cast: reading
 * again can't change it. NOT_STARTED, NOT_LOCKED and CLOSED read the governor's current state,
 * and L2_UNREADABLE can be a passing RPC failure, so those keep polling.
 */
function blockerIsFinal(blocker: LaterVoteBlocker): boolean {
  switch (blocker.code) {
    case "ALREADY_VOTED":
    case "OTHER_L1_ADDRESS":
    case "NO_VOTING_POWER":
      return true;
    case "NEEDS_L2_CLAIM":
      // A contract can't sign and its claim is read at the snapshot. An EOA can still sign.
      return blocker.delegateIsContract;
    default:
      return false;
  }
}

/** The pairing as it stands now, for a proposal whose snapshot isn't locked yet. */
export type PairingNow = {
  /** The Ethereum address the delegate names on Arbitrum One now. */
  arbitrumNames: Address | null;
  /** The delegate signs with its own key (an EOA, or an EIP-7702 account). */
  arbitrumSigns: boolean;
};

/**
 * Before the snapshot locks, what this delegate and voter will need when voting opens. A contract
 * delegate can't sign, so its Arbitrum One claim has to name the voter in time for the snapshot;
 * the spec gives delegates 3 days from a proposal's creation.
 */
export function readinessCopy(
  pairing: PairingNow,
  ctx: CopyCtx
): { tone: "ok" | "warn"; text: string } {
  const voter = named(ctx.voter, ctx);
  // Read now, not at the snapshot: a claim made in the last few days may not count yet.
  if (pairing.arbitrumNames && isAddressEqual(pairing.arbitrumNames, ctx.voter))
    return {
      tone: "ok",
      text: `On Arbitrum One, ${short(ctx.delegate)} names ${voter} as its Ethereum address now. This proposal's snapshot decides: a pairing takes ${PAIRING_WAIT} to count on Ethereum, so a newer one applies to later proposals.`,
    };
  if (pairing.arbitrumSigns && isAddressEqual(ctx.delegate, ctx.voter))
    return {
      tone: "ok",
      text: "Ready: this address signs a free message when you vote. Nothing to do before then.",
    };
  if (pairing.arbitrumSigns)
    return {
      tone: "ok",
      text: `When voting opens, ${short(ctx.delegate)} signs a free message naming ${voter} for this proposal. Pairing the two addresses on Arbitrum One makes that unnecessary.`,
    };
  return {
    tone: "warn",
    text: `${short(ctx.delegate)} is a contract, so it can't sign. On Arbitrum One it has to name ${voter} as its Ethereum address${
      pairing.arbitrumNames
        ? ` (it names ${short(pairing.arbitrumNames)} now)`
        : ""
    }. A pairing takes ${PAIRING_WAIT} to count on Ethereum (up to ${ARBITRUM_CONFIRMATION_WORST_DAYS} if confirmation is delayed). Pair within ${PAIRING_WINDOW_DAYS} days of this proposal's creation, or this proposal won't count these votes.`,
  };
}

function Blocked({
  blocker,
  ctx,
  pairing,
  contractOnEthereum,
  onOpenRpcSettings,
}: {
  blocker: LaterVoteBlocker;
  ctx: CopyCtx;
  pairing: PairingNow | null;
  /** The connected address reads as a contract on Ethereum (not pending, not failed). */
  contractOnEthereum: boolean;
  onOpenRpcSettings: () => void;
}) {
  const copy = blockerCopy(blocker, ctx);
  const early = blocker.code === "NOT_STARTED" || blocker.code === "NOT_LOCKED";
  const readiness = early && pairing ? readinessCopy(pairing, ctx) : null;
  // A contract on Arbitrum One voting as itself is sent to a pair with itself only when it's a
  // contract on Ethereum too (a Safe on both chains). Else, opened with no pair, the page starts
  // from the connected contract and asks for the Ethereum side.
  const pairHref =
    isAddressEqual(ctx.delegate, ctx.voter) &&
    !contractOnEthereum &&
    ((blocker.code === "NEEDS_L2_CLAIM" && blocker.delegateIsContract) ||
      (!!pairing && !pairing.arbitrumSigns))
      ? REGISTRATION_PATH
      : registrationHref({ arbitrum: ctx.delegate, ethereum: ctx.voter });
  return (
    <div
      data-testid="l1-vote-blocked"
      data-code={blocker.code}
      className="space-y-2"
    >
      <p className="text-sm font-medium">{copy.title}</p>
      <p className="text-sm text-muted-foreground">{copy.body}</p>
      {readiness && (
        <div
          data-testid="l1-vote-readiness"
          data-tone={readiness.tone}
          className={
            readiness.tone === "warn"
              ? "space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
              : "text-sm text-muted-foreground"
          }
        >
          <p>{readiness.text}</p>
          {readiness.tone === "warn" && (
            <Button asChild size="sm" variant="outline">
              <Link href={pairHref}>Pair on Arbitrum One</Link>
            </Button>
          )}
        </div>
      )}
      {copy.registration && (
        <Button asChild variant="outline">
          <Link href={pairHref}>Finish pairing</Link>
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

/**
 * The delegate's signature is needed and the connected wallet isn't the delegate: an EOA
 * delegate voting from another Ethereum address, with no Arbitrum One claim naming it at the
 * snapshot. Only the delegate's key can sign, so the voter sends it a link that opens this panel
 * signing for the voter; then the voter pairs on Ethereum and votes.
 */
function NeedsDelegateSignature({
  ctx,
  namedSince,
}: {
  ctx: CopyCtx;
  /** The delegate names this address on Arbitrum One now: it did so after the snapshot. */
  namedSince: boolean;
}) {
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(
        signLinkHref(window.location, ctx.delegate, ctx.voter)
      );
      toast.success(`Link copied. Send it to ${short(ctx.delegate)}.`);
    } catch {
      toast.error("Couldn't copy the link");
    }
  };
  return (
    <div data-testid="l1-vote-needs-delegate" className="space-y-2 text-sm">
      <p className="font-medium">
        {short(ctx.delegate)} has to sign for this address first
      </p>
      <p className="text-muted-foreground">
        {namedSince ? (
          <>
            {short(ctx.delegate)} named this address on Arbitrum One too late
            for this proposal&apos;s snapshot, so for this one it signs a free
            message instead. Here is how:
          </>
        ) : (
          <>
            {short(ctx.delegate)} hasn&apos;t named this address on Arbitrum
            One, so for this proposal it signs a free message instead. Here is
            how:
          </>
        )}
      </p>
      <SigningLinkSteps
        me="voter"
        delegate={ctx.delegate}
        voter={ctx.voter}
        at={1}
        paired={namedSince}
        copy={
          <Button
            type="button"
            size="sm"
            data-testid="l1-vote-copy-sign-link"
            onClick={() => void copyLink()}
          >
            Copy link for {short(ctx.delegate)}
          </Button>
        }
      />
    </div>
  );
}

/**
 * The signing-link flow, the same three steps for both sides: the voter sends the link, the
 * delegate signs and submits, the voter pairs and votes. `at` is the step now due (4: all done).
 */
function SigningLinkSteps({
  me,
  delegate,
  voter,
  at,
  copy,
  namesNow,
  paired,
}: {
  me: "voter" | "delegate";
  delegate: Address;
  voter: Address;
  at: 1 | 2 | 3 | 4;
  copy?: ReactNode;
  /** The delegate's own side: another Ethereum address it names on Arbitrum One now. */
  namesNow?: Address | null;
  /** The delegate names the voter on Arbitrum One already: nothing to pair for later proposals. */
  paired?: boolean;
}) {
  const d = me === "delegate" ? "you" : short(delegate);
  const v = me === "voter" ? "you" : short(voter);
  const steps: ReactNode[] = [
    me === "voter" ? (
      <>
        Send {d} this proposal&apos;s signing link.
        {copy && <span className="mt-1 block">{copy}</span>}
      </>
    ) : (
      <>
        This link asks you to let <Addr value={voter} on="ethereum" full />{" "}
        vote.
      </>
    ),
    me === "delegate" ? (
      <>
        You sign a free message and submit the proofs below: 1 signature and 1
        Ethereum transaction. Once you have, only{" "}
        <Addr value={voter} on="ethereum" full /> can vote with this voting
        power on this proposal, and on any other proposal that reads the same
        Arbitrum One snapshot. That can&apos;t be undone.
        {namesNow && (
          <span
            data-testid="l1-vote-sign-overrides"
            className="mt-2 block rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-foreground"
          >
            On Arbitrum One you name <Addr value={namesNow} on="ethereum" /> as
            your Ethereum address now. Signing lets{" "}
            <Addr value={voter} on="ethereum" full /> vote instead of{" "}
            <Addr value={namesNow} on="ethereum" /> on this proposal, and on any
            other proposal that reads the same Arbitrum One snapshot.
          </span>
        )}
      </>
    ) : (
      <>
        {d} connects its wallet, opens the link, signs and submits: 1 signature
        and 1 Ethereum transaction.
      </>
    ),
    me === "voter" ? (
      <>
        Once {d} is done, come back through the same link with this address to
        pair (once) and vote. If you keep this page open, it updates by itself.
      </>
    ) : (
      <>
        {v} opens this proposal from this link, pairs with your address on
        Ethereum (once) and votes.
      </>
    ),
  ];
  return (
    <div className="space-y-2">
      <ol className="space-y-2" data-testid="l1-vote-signing-steps">
        {steps.map((text, i) => {
          const n = i + 1;
          const state = n < at ? "done" : n === at ? "now" : "later";
          return (
            <li
              key={n}
              data-state={state}
              className="flex items-start gap-2 text-sm"
            >
              <span
                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                  state === "done"
                    ? "bg-green-600 text-white"
                    : state === "now"
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                }`}
              >
                {state === "done" ? (
                  <Check className="h-3 w-3" strokeWidth={3} />
                ) : (
                  n
                )}
              </span>
              <span
                className={
                  state === "now" ? "flex-1" : "flex-1 text-muted-foreground"
                }
              >
                {text}
              </span>
            </li>
          );
        })}
      </ol>
      {!paired && (
        <p className="text-xs text-muted-foreground">
          To skip this on future proposals, {short(delegate)} names{" "}
          {short(voter)} on Arbitrum One. That takes {PAIRING_WAIT} to count on
          Ethereum.{" "}
          <Link
            href={registrationHref({ arbitrum: delegate, ethereum: voter })}
            className="underline"
          >
            Pair on Arbitrum One
          </Link>
        </p>
      )}
    </div>
  );
}

const arb = (wei: bigint) => Number(formatUnits(wei, 18)).toLocaleString();

type SnapshotPowerValue = {
  votingPower: bigint;
  l2Block: bigint;
  /**
   * Set on a NEEDS_L2_CLAIM read: the Ethereum wallet the delegate named at the snapshot, the only
   * one that can vote with this power on this proposal, or null for none.
   */
  onlyFrom?: Address | null;
};

/**
 * The delegate's voting power as the panel shows it: at the snapshot's Arbitrum One block (what
 * the proposal counts), or before the first vote fixes that block, now, as a preview.
 */
type ShownPower =
  | ({ kind: "snapshot"; l2BlockTime: Date | null } & SnapshotPowerValue)
  | { kind: "now"; votingPower: bigint };

function PowerAmount({ power }: { power: ShownPower }) {
  return power.kind === "snapshot" ? (
    <strong data-testid="l1-vote-power">{arb(power.votingPower)} ARB</strong>
  ) : (
    <strong data-testid="l1-vote-power-now">
      {arb(power.votingPower)} ARB{" "}
      <span className="font-normal text-muted-foreground">now</span>
    </strong>
  );
}

function PowerDetail({
  power,
  voter,
}: {
  power: ShownPower;
  /** The voting wallet shown beside it, if any. */
  voter?: Address | null;
}) {
  // Not counted for the voting wallet shown when only another wallet, or none, can use it.
  const elsewhere =
    power.kind === "snapshot" &&
    power.onlyFrom !== undefined &&
    !(power.onlyFrom && voter && isAddressEqual(power.onlyFrom, voter));
  return power.kind === "snapshot" ? (
    <span data-testid="l1-vote-power-at">
      {elsewhere ? "Voting power" : "Counted"} at Arbitrum One block{" "}
      {power.l2Block.toLocaleString()}
      {power.l2BlockTime ? ` (${power.l2BlockTime.toLocaleDateString()})` : ""},
      the block this proposal&apos;s snapshot uses
      {elsewhere &&
        (power.onlyFrom ? (
          <>
            . Only <Addr value={power.onlyFrom} on="ethereum" /> can vote with
            it on this proposal.
          </>
        ) : (
          ". No Ethereum wallet can vote with it on this proposal."
        ))}
    </span>
  ) : (
    <span data-testid="l1-vote-power-now-note">
      This number can change before you vote. This proposal counts voting power
      at an Arbitrum One block from about {ARBITRUM_CONFIRMATION_DAYS} days
      before its snapshot. The first vote fixes that block, and this panel then
      shows the power that counts.
    </span>
  );
}

/**
 * The spec's actions for a voter after the first (L1 voting user flow, steps 4 to 6, then the
 * vote), always all shown: each is either still to do or already on chain for this proposal.
 * The wallet prompts behind them are the run's rows (sign, proofs, claim, vote).
 */
export type ActionKind = "votes" | "address" | "claim" | "vote";
type ActionStatus = RowStatus | "before";

export function actionRows(
  plan: ReadyVote | null,
  rows: RunRow[],
  kinds: readonly ActionKind[]
): { kind: ActionKind; status: ActionStatus; tx?: Hex }[] {
  const run = (k: VoteStepKind) => rows.find((r) => r.kind === k);
  return kinds.map((kind) => {
    if (kind === "votes" && plan?.votesProven)
      return { kind, status: "before" };
    if (kind === "address" && plan?.addressProven)
      return { kind, status: "before" };
    if (kind === "claim" && plan && !plan.l1Claim)
      return { kind, status: "before" };
    const row =
      kind === "votes"
        ? run("proofs")
        : kind === "address"
          ? run("sign")?.status === "wallet"
            ? run("sign")
            : run("proofs")
          : run(kind);
    return { kind, status: row?.status ?? "todo", tx: row?.tx };
  });
}

/** How many calls the proofs transaction makes: more than one go out as one aggregate3. */
const proofCallCount = (plan: ReadyVote | null) =>
  plan ? plan.proofCalls.length + (plan.needsSignature ? 1 : 0) : 0;

function actionCopy(
  kind: ActionKind,
  plan: ReadyVote | null,
  ctx: CopyCtx
): { text: string; cost: string; before: string } {
  const delegate = isAddressEqual(ctx.delegate, ctx.connected)
    ? "this address"
    : short(ctx.delegate);
  const voter = named(ctx.voter, ctx);
  const together = proofCallCount(plan) > 1 && !!plan && !plan.votesProven;
  switch (kind) {
    case "votes":
      return {
        text: `Prove the voting power delegated to ${delegate} at the snapshot`,
        cost: together
          ? "1 transaction, together with step 2"
          : "1 transaction",
        before: "Already proven for this proposal",
      };
    case "address":
      return {
        text: isAddressEqual(ctx.delegate, ctx.voter)
          ? "Prove that this address votes with its own votes"
          : `Prove that ${voter} votes for ${delegate}`,
        cost: plan?.needsSignature
          ? together
            ? "Sign a free message, then sent with step 1"
            : "Sign a free message, then 1 transaction"
          : together
            ? "From its Arbitrum One pairing, sent with step 1"
            : "From its Arbitrum One pairing, 1 transaction",
        before: "Already proven for this proposal",
      };
    case "claim": {
      const replaces = plan?.l1Claim?.replaces;
      return {
        text: replaces
          ? `Re-pair this address on Ethereum from ${short(replaces)} to ${short(ctx.delegate)}`
          : isAddressEqual(ctx.delegate, ctx.voter)
            ? "Pair this address with the same address on Arbitrum One"
            : `Pair this address with your Arbitrum One address ${short(ctx.delegate)}`,
        cost: "1 transaction, one time",
        before: "Already paired on Ethereum",
      };
    }
    case "vote":
      return { text: "Cast your vote", cost: "1 transaction", before: "" };
  }
}

const PROOF_METHOD: Record<ProofCall["kind"], string> = {
  votes: "proveVotes",
  delegateMappingRoot: "proveDelegateMappingStorageRoot",
  l1Address: "proveL1Address",
};
const MULTICALL_NOTE =
  "Steps 1 and 2 are sent as one Multicall3.aggregate3 transaction. If any call fails, none of them apply.";
const BEFORE_NOTE =
  "Already on chain for this proposal's snapshot, sent by you or anyone else. Sending it again would revert (AlreadyProven).";

/**
 * The contract calls behind an action, in the order the transaction makes them. Mirrors
 * proofTransaction and the run in L1VotePanel; the test decodes the sends to keep them in step.
 */
export function actionCalls(
  kind: ActionKind,
  plan: ReadyVote | null
): { calls: string[]; note?: string } {
  const multi = proofCallCount(plan) > 1 ? MULTICALL_NOTE : undefined;
  switch (kind) {
    case "votes":
      return {
        calls: ["L2StateMirror.proveVotes"],
        note: plan?.votesProven ? BEFORE_NOTE : multi,
      };
    case "address":
      if (plan?.addressProven)
        return {
          calls: [
            "L2StateMirror.claimL1AddressBySig or L2StateMirror.proveL1Address",
          ],
          note: BEFORE_NOTE,
        };
      if (plan?.needsSignature)
        return {
          calls: [
            "ClaimL1Address (EIP-712 signature, no transaction)",
            "L2StateMirror.claimL1AddressBySig",
          ],
          note: multi,
        };
      return {
        calls: (plan?.proofCalls ?? [])
          .filter((c) => c.kind !== "votes")
          .map((c) => `L2StateMirror.${PROOF_METHOD[c.kind]}`),
        note: multi,
      };
    case "claim":
      return {
        calls: ["DelegateMapping.claim"],
        note:
          plan && !plan.l1Claim
            ? "Already done: this address names the delegate on Ethereum."
            : "On Ethereum, once per address.",
      };
    case "vote":
      return { calls: ["L1ArbitrumGovernor.castVote"] };
  }
}

function ActionCalls({
  n,
  kind,
  plan,
}: {
  n: number;
  kind: ActionKind;
  plan: ReadyVote | null;
}) {
  const { calls, note } = actionCalls(kind, plan);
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

const VOTER_ACTIONS: readonly ActionKind[] = [
  "votes",
  "address",
  "claim",
  "vote",
];
/** A delegate letting another address vote does the proofs only; pairing and voting are the voter's. */
const AUTHORIZE_ACTIONS: readonly ActionKind[] = ["votes", "address"];

function Ready({
  vote,
  plan,
  rows,
  running,
  authorize,
  authorizeChecked,
  codePending,
  inputInvalid,
  queued,
  queuedPlan,
  onResend,
  support,
  supportLabel,
  onSupport,
  onVote,
  ctx,
}: {
  vote: ReadyVote | null;
  /** The vote as read when the run started, so steps it does aren't shown as done before. */
  plan: ReadyVote | null;
  rows: RunRow[];
  running: boolean;
  /** Proving for another Ethereum address instead of voting. */
  authorize: boolean;
  /** The delegate ticked that it knows the address it proves for: proving waits for it. */
  authorizeChecked: boolean;
  /** Whether this address is a contract on Ethereum isn't known yet; a Safe runs differently. */
  codePending: boolean;
  /** The Change box holds something that isn't an address. */
  inputInvalid: boolean;
  /** A step went to a contract wallet's queue (a Safe) and hasn't run yet. */
  queued: boolean;
  /** The read the queued step was built from, while it waits: its calls are what was queued. */
  queuedPlan: ReadyVote | null;
  /** Sends the queued step again, for when its owners rejected it. */
  onResend?: () => void;
  support: number;
  supportLabel: string;
  onSupport: (value: number) => void;
  onVote: () => void;
  ctx: CopyCtx;
}) {
  const shownPlan = plan ?? vote;
  const actions = actionRows(
    shownPlan,
    rows,
    authorize ? AUTHORIZE_ACTIONS : VOTER_ACTIONS
  );
  const prompts = shownPlan
    ? voteSteps(shownPlan).filter(
        (k) => !authorize || k === "sign" || k === "proofs"
      )
    : [];
  const showCalls =
    env.NEXT_PUBLIC_FEATURE_FLAG_L1_CONTRACT_ACTION_INFO === "true";
  const signatures = prompts.filter((k) => k === "sign").length;
  const transactions = prompts.length - signatures;

  return (
    <div className="space-y-4">
      {!authorize && (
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
      )}

      <div className="space-y-3 rounded-md border bg-muted/30 p-3">
        <p className="text-sm text-muted-foreground">
          {authorize
            ? `What ${short(ctx.voter)} needs from you for this proposal:`
            : "What a vote here takes for this proposal:"}
        </p>
        <ol className="text-sm" data-testid="l1-vote-steps">
          {actions.map((row, i) => {
            const copy = actionCopy(row.kind, shownPlan, ctx);
            const active =
              row.status === "wallet" || row.status === "confirming";
            const done = row.status === "done" || row.status === "before";
            return (
              <li
                key={row.kind}
                data-kind={row.kind}
                data-status={row.status}
                className="relative flex items-start gap-3 pb-4 last:pb-0"
              >
                {i < actions.length - 1 && (
                  <span
                    aria-hidden
                    className="absolute left-3 top-7 bottom-1 w-px -translate-x-1/2 bg-border"
                  />
                )}
                <StepMarker
                  n={i + 1}
                  state={done ? "done" : active ? "active" : "todo"}
                />
                <span className="flex-1 space-y-0.5 pt-0.5">
                  <span
                    className={done ? "block text-muted-foreground" : "block"}
                  >
                    {copy.text}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {row.status === "before"
                      ? copy.before
                      : row.status === "wallet"
                        ? "Confirm in your wallet…"
                        : row.status === "confirming"
                          ? "Confirming on Ethereum…"
                          : row.status === "queued"
                            ? "Sent to your wallet's queue (for a Safe, its owners sign and execute it)"
                            : copy.cost}
                  </span>
                  {row.tx && row.status !== "queued" && (
                    <TxLink hash={row.tx} chainId={ctx.chainId} />
                  )}
                </span>
                {showCalls && (
                  <ActionCalls
                    n={i + 1}
                    kind={row.kind}
                    plan={queuedPlan ?? shownPlan}
                  />
                )}
              </li>
            );
          })}
        </ol>
      </div>

      {queued && (
        <p
          data-testid="l1-vote-queued"
          className="text-sm text-muted-foreground"
        >
          This address is a contract on Ethereum, so each step waits in its
          queue. Once it runs, this panel updates; then continue with the next
          step.
        </p>
      )}

      {onResend && !running && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>
            If its owners rejected the queued transaction, send this step to the
            queue again.
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="l1-vote-send-again"
            onClick={onResend}
          >
            Send again
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          data-testid="l1-vote-submit"
          onClick={onVote}
          disabled={
            running ||
            codePending ||
            inputInvalid ||
            (authorize && !authorizeChecked) ||
            !vote ||
            prompts.length === 0
          }
        >
          {running
            ? authorize
              ? "Submitting…"
              : "Voting…"
            : authorize
              ? `Sign and submit for ${short(ctx.voter)}`
              : queued
                ? "Continue"
                : `Vote ${supportLabel}`}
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
          proofs of Arbitrum state that the contract checks itself. Each proof
          is stored once per delegate per snapshot: if you, or anyone else,
          already sent it for this proposal, its step shows as already proven.
          Pairing this address with its delegate on Ethereum is needed once per
          address.
        </p>
      </details>
    </div>
  );
}
