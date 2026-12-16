import { useAppKit } from "@reown/appkit/react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext } from "react";
import { toast } from "sonner";
import {
  type Address,
  BaseError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  type Hex,
  isAddress,
  isAddressEqual,
  parseAbi,
  type TransactionReceipt,
  WaitForTransactionReceiptTimeoutError,
  zeroAddress,
} from "viem";
import { useWriteContract } from "wagmi";

import { AddressName } from "@/components/l1-voting/registration/AddressName";
import { useTxActions } from "@/components/l1-voting/registration/tx";
import {
  type EthereumToday,
  selfDelegatedVotes,
} from "@/components/l1-voting/registration/voting-power";
import { ARBITRUM_CHAIN_ID } from "@/config/arbitrum-governance";
import { l2ChainId } from "@/config/chains";
import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import {
  L1VotingApiContext,
  useL1Pairing,
  useSuggestedDelegates,
} from "@/hooks/use-l1-pairing";
import { formatVotingPower } from "@/lib/format-utils";
import { tokenVotesAbi } from "@/lib/l1-voting/later-vote";
import { signsWithOwnKey } from "@/lib/l1-voting/pairing";
import { SAFE_ABI } from "@/lib/l1-voting/safe";
import { waitForSentTx } from "@/lib/l1-voting/sent-tx";
import { ARBITRUM_CONFIRMATION_DAYS } from "@/lib/l1-voting/timing";
import { type PinnedDeployment } from "@/lib/l1-voting/trust";

import { type Side, usePairingDraft } from "./use-pairing-draft";

/** Registration only reads the ARB token. Both writes go to delegate mappings. */
const TOKEN_DELEGATION_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function delegates(address account) view returns (address)",
]);

async function confirmRegistration(
  client: Parameters<typeof waitForSentTx>[0],
  hash: Hex,
  sent: (hash: Hex) => void
) {
  sent(hash);
  // A wait that timed out leaves the transaction pending, so it waits on the same hash again.
  let receipt: TransactionReceipt | null = null;
  while (!receipt)
    receipt = await waitForSentTx(client, hash).catch((error: unknown) => {
      if (error instanceof WaitForTransactionReceiptTimeoutError) return null;
      throw error;
    });
  if (receipt.transactionHash !== hash) sent(receipt.transactionHash);
  if (receipt.status !== "success")
    throw new Error("Transaction failed on chain");
}

export function useRegistration(deployment: PinnedDeployment) {
  const draft = usePairingDraft(deployment);
  const {
    address,
    l1Id,
    l2Id,
    l1,
    l2,
    userPair,
    namedByShown,
    choosing,
    pair,
    pin,
    arbitrum,
    ethereum,
    pairKey,
    pairing,
    arbitrumClaim,
    arbitrumCode,
  } = draft;
  const ethereumIsWallet = !!ethereum && isAddressEqual(ethereum, address);
  const { open } = useAppKit();
  const queryClient = useQueryClient();

  const ensureL1 = useEnsureChain(l1Id);
  const ensureL2 = useEnsureChain(l2Id);
  const { writeContractAsync } = useWriteContract();
  const api = useContext(L1VotingApiContext);

  // Display only: when the Arbitrum One side becomes visible on Ethereum, whether it was removed,
  // and the transactions behind done steps. Everything the page acts on comes from the chains.
  const { data: indexed, refetch: refetchIndexed } = useQuery({
    queryKey: ["l1-voting", "registration", arbitrum],
    queryFn: () => api.registration(arbitrum!),
    enabled: !!arbitrum,
    refetchInterval: 10_000,
    retry: false,
  });

  // The Arbitrum One side's owners if it's a Safe (none for an EOA): that tells a Safe, which is
  // connected from Safe{Wallet}, from a contract this page can't drive.
  const {
    data: owners,
    isLoading: ownersLoading,
    error: ownersError,
    refetch: refetchOwners,
  } = useQuery({
    queryKey: ["l1-voting", "safe-owners", arbitrum],
    queryFn: async () => {
      const value = await l2!
        .readContract({
          address: arbitrum!,
          abi: SAFE_ABI,
          functionName: "getOwners",
        })
        .catch((error: unknown) => {
          // A revert or no data: the contract has no getOwners, so it isn't a Safe. A read that
          // failed on the way stays an error.
          if (
            error instanceof BaseError &&
            error.walk(
              (e) =>
                e instanceof ExecutionRevertedError ||
                e instanceof ContractFunctionZeroDataError
            )
          )
            return [];
          throw error;
        });
      return Array.isArray(value) ? (value as Address[]) : [];
    },
    enabled: !!l2 && !!arbitrum && !signsWithOwnKey(arbitrumCode),
    retry: false,
  });

  // The ARB token on Arbitrum One, from the pin (checked against Ethereum when the page loaded).
  const token = deployment.l2Token;
  const votesNow = (who: Address | null) => ({
    queryKey: ["l1-voting", "votes-now", token, who],
    queryFn: () =>
      l2!.readContract({
        address: token,
        abi: tokenVotesAbi,
        functionName: "getVotes",
        args: [who!],
      }),
    enabled: !!l2 && !!who,
  });
  const { data: votingPower } = useQuery(votesNow(arbitrum));
  const { data: ownVotes } = useQuery(
    votesNow(ethereumIsWallet ? address : null)
  );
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
    enabled: ethereumIsWallet && !!l2 && ownVotes !== undefined,
  });
  // What the pair's Ethereum side votes with on Ethereum today, before this pair: the Arbitrum One
  // address it names there, or itself when it names none (the vote panel falls back to the voter).
  // Another address counts only once it names the Ethereum side back on Arbitrum One, or signs for
  // it on each proposal.
  const namesToday =
    pairing && ethereumIsWallet && ethereum !== zeroAddress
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
  const { data: todayVotes } = useQuery(votesNow(namesToday));
  const todayStatus = namesPairSide ? pairing?.status : todayPairing?.status;
  // An EOA there can still sign for this wallet on a proposal, even while it names another wallet.
  const todaySigns = namesPairSide
    ? pairing?.arbitrumSigns
    : todayPairing?.arbitrumSigns;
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
  const {
    delegates: namedBy,
    powers,
    isPending: loadingPowers,
  } = useSuggestedDelegates(
    ethereumIsWallet ? address : undefined,
    l2,
    deployment
  );
  // The addresses that named this wallet listed: the first ones, and always the one on screen.
  const shownNamedBy = namedBy.filter(
    (a, i) => i < namedByShown || (!!arbitrum && isAddressEqual(a, arbitrum))
  );
  // Fall back to individual reads for visible rows that the batch could not price.
  const missing = loadingPowers
    ? []
    : shownNamedBy.filter((a) => !powers?.has(a));
  const fallback = useQueries({
    queries: missing.map(votesNow),
    combine: (results) => new Map(missing.map((a, i) => [a, results[i]?.data])),
  });

  const onSettled = useCallback(() => {
    void refetchIndexed();
    void queryClient.invalidateQueries({ queryKey: ["l1-voting", "claim"] });
  }, [refetchIndexed, queryClient]);
  const { states, busy, run } = useTxActions(onSettled, pairKey);

  // An action keeps the pair through the wallet switch that usually follows.
  const pinCurrent = () => {
    if (pair && !userPair) pin(pair);
  };

  // Each chain's mapping names the address on the other chain.
  const claimOn = (side: Side) => {
    pinCurrent();
    const onArbitrum = side === "arbitrum";
    const chainId = onArbitrum ? l2Id : l1Id;
    const client = onArbitrum ? l2! : l1!;
    const target = onArbitrum ? ethereum! : arbitrum!;
    return run(
      onArbitrum ? "name-ethereum" : "name-arbitrum",
      {
        label: onArbitrum
          ? "name your Ethereum address on Arbitrum One"
          : "name your Arbitrum address on Ethereum",
        chainName: onArbitrum ? "Arbitrum One" : "Ethereum",
        chainId,
      },
      async (sent, queued) => {
        await (onArbitrum ? ensureL2 : ensureL1).ensure();
        // A Safe’s response is a queue hash. Only the chain read can mark its step done.
        const queues = onArbitrum
          ? !pairing!.arbitrumSigns
          : !signsWithOwnKey(await client.getCode({ address }));
        const hash = await writeContractAsync({
          address: onArbitrum
            ? deployment.l2DelegateMapping
            : deployment.l1DelegateMapping,
          abi: DelegateMappingAbi,
          functionName: "claim",
          args: [target],
          chainId,
        });
        if (queues) {
          queued();
          toast.success("Sent to the Safe's queue");
          return;
        }
        await confirmRegistration(client, hash, sent);
        toast.success(
          !onArbitrum
            ? "Named on Ethereum"
            : target === zeroAddress
              ? "Removed on Arbitrum One"
              : "Named on Arbitrum One"
        );
      }
    );
  };

  if (!pair) return { pair: null, draft } as const;

  const status = pairing?.status;
  const arbitrumIsWallet = draft.arbitrumIsOwn;
  // "Not named back" and "Needs a signature per proposal" come from the Ethereum side's own claim,
  // which any address can send. They show only when this wallet is that side; otherwise the pair is
  // half done.
  const badgeStatus =
    !ethereumIsWallet && (status === "broken" || status === "signing")
      ? "half"
      : status;
  // Who the page sets up. "voter": the wallet votes on Ethereum and picks whose voting power.
  // "holder": the wallet holds the voting power and picks the wallet that votes with it. A Safe is
  // a holder only when it's the wallet connected, from Safe{Wallet}: a signer's wallet is just
  // itself. "other": a linked pair with neither side this wallet; both sides show, with Change.
  // A contract paired with its own address is a holder too: it names that address on Ethereum.
  const contractHolder =
    arbitrumIsWallet &&
    draft.ownArbitrumCode.isSuccess &&
    !signsWithOwnKey(draft.ownArbitrumCode.data);
  const mode: "voter" | "holder" | "other" =
    ethereumIsWallet && !contractHolder
      ? "voter"
      : arbitrumIsWallet
        ? "holder"
        : "other";
  const inputOpen = (side: Side) =>
    choosing === side || (mode === "other" && pair[side] === "");
  const arbitrumNamesNow = arbitrumClaim.data ?? null;
  // With no pairing to read it from, a failed read leaves what it names unknown, not none.
  const arbitrumClaimFailed = !pairing && arbitrumClaim.isError;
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
  const selfDelegated =
    ownVotes === undefined
      ? undefined
      : selfDelegatedVotes(ownVotes, ownDelegation, address);
  const fromOthers =
    ownVotes === undefined || selfDelegated === undefined
      ? undefined
      : ownVotes - selfDelegated;
  // Existing delegation is already included in the selected address's voting power.
  const delegatedToArbitrum =
    ownDelegation &&
    arbitrum &&
    !arbitrumIsWallet &&
    isAddressEqual(ownDelegation.delegatesTo, arbitrum)
      ? ownDelegation.balance
      : undefined;
  const alreadyDelegated =
    delegatedToArbitrum !== undefined && delegatedToArbitrum > BigInt(0);

  return {
    draft,
    pair,
    status,
    arbitrumIsWallet,
    ethereumIsWallet,
    badgeStatus,
    mode,
    inputOpen,
    A,
    E,
    fmt,
    actions: {
      open,
      ensureL1,
      ensureL2,
      states,
      busy,
      pinCurrent,
      claimOn,
    },
    safe: { owners, ownersLoading, ownersError, refetchOwners },
    power: { votingPower, ownVotes, todayVotes },
    todayInfo: {
      todayPairingError,
      refetchTodayPairing,
      todayStatus,
      todaySigns,
      todayFailed,
      ethereumToday,
    },
    suggestions: { namedBy, powers, shownNamedBy, fallback },
    delegation: {
      selfDelegated,
      fromOthers,
      delegatedToArbitrum,
      alreadyDelegated,
    },
    claim: {
      arbitrumNamesNow,
      arbitrumClaimFailed,
      revoked,
      indexedClaim,
      provable,
      visibleBy,
      indexed,
    },
  };
}
export type Registration = Exclude<
  ReturnType<typeof useRegistration>,
  { pair: null }
>;
