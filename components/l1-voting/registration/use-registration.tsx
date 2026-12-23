import { useAppKit } from "@reown/appkit/react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type Address,
  BaseError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  isAddressEqual,
  parseAbi,
  type PublicClient,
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
import { ARBITRUM_CONFIRMATION_DAYS } from "@/lib/l1-voting/timing";
import { type PinnedDeployment } from "@/lib/l1-voting/trust";
import { checkedRegistration } from "./checked-registration";

import { type Side, usePairingDraft } from "./use-pairing-draft";

/** Registration only reads the ARB token. Both writes go to delegate mappings. */
const TOKEN_DELEGATION_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function delegates(address account) view returns (address)",
]);

/**
 * A Safe's owners, or none for any other contract. A nonempty result is a display hint, never
 * proof of who controls a wallet.
 */
export function useSafeOwners(
  client: PublicClient | undefined,
  side: Side,
  address: Address | null
) {
  return useQuery({
    queryKey: ["l1-voting", "safe-owners", side, client?.uid, address],
    queryFn: async () => {
      const safe = { address: address!, abi: SAFE_ABI } as const;
      // Other wallet contracts have getOwners too, but not getThreshold.
      const [value] = await Promise.all([
        client!.readContract({ ...safe, functionName: "getOwners" }),
        client!.readContract({ ...safe, functionName: "getThreshold" }),
      ]).catch((error: unknown) => {
        // A contract without one of them can revert or return no data. A failed
        // network read stays an error so the user can retry it.
        if (
          error instanceof BaseError &&
          error.walk(
            (e) =>
              e instanceof ExecutionRevertedError ||
              e instanceof ContractFunctionZeroDataError
          )
        )
          return [[]];
        throw error;
      });
      return Array.isArray(value) ? (value as Address[]) : [];
    },
    enabled: !!client && !!address,
    staleTime: 10_000,
    retry: false,
  });
}

export function useRegistration(deployment: PinnedDeployment) {
  const draft = usePairingDraft(deployment);
  const {
    address,
    l1Id,
    l2Id,
    l1,
    l2,
    namedByShown,
    choosing,
    pair,
    pinCurrent,
    arbitrum,
    ethereum,
    pairKey,
    pairing,
    arbitrumClaim,
    arbitrumCode,
  } = draft;
  const ethereumIsWallet = !!ethereum && isAddressEqual(ethereum, address);
  const app = useAppKit();
  const open = (side: Side) => {
    pinCurrent();
    const wallet = side === "arbitrum" ? arbitrum : ethereum;
    if (draft.session) {
      if (wallet) draft.session.connect(wallet, side);
    } else void app.open();
  };
  // A network switch can outlive the reviewed pair. Invalidate the pending request
  // even if a later poll restores the original claim before the switch finishes.
  const reviewVersion = useRef(0);
  useLayoutEffect(() => {
    const version = reviewVersion.current;
    return () => {
      reviewVersion.current = version + 1;
    };
  }, [
    address,
    l1Id,
    l2Id,
    draft.confirmation,
    draft.readsFailed,
    pairing?.ethereumNames,
    pairing?.arbitrumSigns,
  ]);
  const ethereumOwners = useSafeOwners(
    l1,
    "ethereum",
    ethereumIsWallet || !ethereum
      ? draft.contractOnEthereum
        ? address
        : null
      : ethereum !== zeroAddress
        ? ethereum
        : null
  );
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
    select: (body) => checkedRegistration(body, arbitrum),
    enabled: !!arbitrum,
    refetchInterval: 10_000,
    retry: false,
  });

  const {
    data: owners,
    isLoading: ownersLoading,
    error: ownersError,
    refetch: refetchOwners,
  } = useSafeOwners(
    l2,
    "arbitrum",
    !signsWithOwnKey(arbitrumCode) ? arbitrum : null
  );

  // The ARB token on Arbitrum One, from the pin (checked against Ethereum when the page loaded).
  const token = deployment.l2Token;
  // The contract each step calls, by the chain it's on.
  const mappings = {
    arbitrum: deployment.l2DelegateMapping,
    ethereum: deployment.l1DelegateMapping,
  };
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
  const delegationAt = (who: Address, enabled: boolean) => ({
    queryKey: ["l1-voting", "own-delegation", token, who],
    queryFn: async () => {
      const arb = { address: token, abi: TOKEN_DELEGATION_ABI } as const;
      const [balance, delegatesTo] = await Promise.all([
        l2!.readContract({
          ...arb,
          functionName: "balanceOf",
          args: [who],
        }),
        l2!.readContract({
          ...arb,
          functionName: "delegates",
          args: [who],
        }),
      ]);
      return { balance, delegatesTo };
    },
    enabled: enabled && !!l2,
  });
  const { data: ownDelegation } = useQuery(
    delegationAt(address, ethereumIsWallet && ownVotes !== undefined)
  );
  // A Safe handoff can connect a different wallet on Ethereum. Keep the
  // source's balance separate from the connected wallet's own delegation.
  const { data: sourceDelegation } = useQuery(
    delegationAt(
      arbitrum ?? address,
      !!owners?.length &&
        votingPower !== undefined &&
        (ethereumIsWallet || draft.arbitrumIsOwn)
    )
  );
  const sourceHeld =
    arbitrum && votingPower !== undefined
      ? selfDelegatedVotes(votingPower, sourceDelegation, arbitrum)
      : undefined;
  // What the pair's Ethereum side votes with on Ethereum today, before this pair: the Arbitrum One
  // address it names there, or itself when it names none (the vote panel falls back to the voter).
  // Another address counts only once it names the Ethereum side back on Arbitrum One, or signs for
  // it for the snapshot. The wallet's own claim gives it, so it stays while a new pair is read.
  const namesToday =
    ethereumIsWallet && draft.ownEthereumNames !== undefined
      ? (draft.ownEthereumNames ?? address)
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
  // The wallet's own voting power: a wallet that signs with its own key can use it. A contract
  // can't sign, so it counts only for a contract on both chains that names itself on Arbitrum One.
  const ownCode = {
    ethereum: draft.ownEthereumCode.data,
    arbitrum: draft.ownArbitrumCode.data,
  };
  const ownCounts =
    ownCode.ethereum === undefined || ownCode.arbitrum === undefined
      ? undefined
      : signsWithOwnKey(ownCode.ethereum) && signsWithOwnKey(ownCode.arbitrum)
        ? true
        : !signsWithOwnKey(ownCode.ethereum) &&
          !signsWithOwnKey(ownCode.arbitrum) &&
          !!draft.ownArbitrumNames &&
          isAddressEqual(draft.ownArbitrumNames, address);
  // The pair on screen says so itself when its own read failed.
  const ethereumToday: EthereumToday | null =
    namesToday && !(namesPairSide && !pairing && draft.pairingError)
      ? {
          source: namesToday,
          own: !namesOther,
          votes: todayVotes,
          counts: !namesOther
            ? ownCounts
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

  const { states, busy, run } = useTxActions(
    () => {
      void refetchIndexed();
      void queryClient.invalidateQueries({ queryKey: ["l1-voting", "claim"] });
    },
    pairKey,
    address,
    {
      arbitrum: {
        chainId: l2Id,
        mapping: mappings.arbitrum,
        client: l2,
        read: draft.ownArbitrumNames,
      },
      ethereum: {
        chainId: l1Id,
        mapping: mappings.ethereum,
        client: l1,
        read: draft.ownEthereumNames,
      },
    },
    !!draft.session
  );

  // Each chain's mapping names the address on the other chain.
  const claimOn = (side: Side) => {
    if (
      !pairing ||
      draft.readsFailed ||
      draft.unavailableSide ||
      !draft.ownArbitrumCode.isSuccess ||
      !draft.ownEthereumCode.isSuccess
    )
      return;
    const reviewed = reviewVersion.current;
    pinCurrent();
    const onArbitrum = side === "arbitrum";
    const chainId = onArbitrum ? l2Id : l1Id;
    const target = onArbitrum ? ethereum! : arbitrum!;
    return run(
      side,
      onArbitrum
        ? "name your Ethereum address on Arbitrum One"
        : "name the voting power source on Ethereum",
      target,
      async () => {
        try {
          await (onArbitrum ? ensureL2 : ensureL1).ensure();
        } catch {
          return; // useEnsureChain has said why, or the user declined the switch.
        }
        // A switch can finish before the next poll. Check the returned values
        // directly, without waiting for React to commit the refreshed queries.
        const [[arb, eth, code, otherCode], own, voterAvailable] =
          await Promise.all([
            draft.refetchPairing(),
            draft.ownEthereumCode.refetch(),
            draft.checkVoterDeployment(),
          ]);
        if (
          reviewVersion.current !== reviewed ||
          !voterAvailable ||
          !arb.isSuccess ||
          !eth.isSuccess ||
          !code.isSuccess ||
          (otherCode && !otherCode.isSuccess) ||
          !own.isSuccess ||
          arb.data !== pairing.arbitrumNames ||
          eth.data !== pairing.ethereumNames ||
          (signsWithOwnKey(code.data) && signsWithOwnKey(otherCode?.data)) !==
            pairing.arbitrumSigns ||
          signsWithOwnKey(own.data) === draft.contractOnEthereum
        )
          throw new Error(
            "Nothing was sent: the pairing changed or could not be read again. Check it and try again."
          );
        const queues = onArbitrum
          ? !pairing.arbitrumSigns
          : draft.contractOnEthereum;
        const hash = await writeContractAsync({
          account: address,
          address: mappings[side],
          abi: DelegateMappingAbi,
          functionName: "claim",
          args: [target],
          chainId,
        });
        if (queues) {
          toast.success(
            (onArbitrum ? owners : ethereumOwners.data)?.length
              ? "Sent to the Safe's queue"
              : "Submitted to the contract wallet"
          );
        }
        return { hash, queued: queues };
      }
    );
  };

  const [choosingSource, setChoosingSource] = useState(false);
  if (!pair) return { pair: null, draft } as const;

  const status = pairing?.status;
  const arbitrumIsWallet = draft.arbitrumIsOwn;
  // "Not named back" and the signature status come from the Ethereum side's own claim,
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
    ethereumIsWallet && (!contractHolder || choosingSource)
      ? "voter"
      : arbitrumIsWallet
        ? "holder"
        : "other";
  const inputOpen = (side: Side) =>
    choosing === side || (mode === "other" && pair[side] === "");
  const arbitrumNamesNow = arbitrumClaim.data ?? null;
  // With no pairing to read it from, a failed read leaves what it names unknown, not none.
  const arbitrumClaimFailed = !pairing && arbitrumClaim.isError;
  const revoked =
    !arbitrumNamesNow &&
    indexed?.l2Claim?.revoked === true &&
    isAddressEqual(indexed.l2Claim.l1Address, zeroAddress);
  // The indexer's record speaks for the claim on screen only when it names the same address:
  // right after a new claim it can still describe the one before.
  const indexedClaim =
    indexed?.l2Claim &&
    !indexed.l2Claim.revoked &&
    arbitrumNamesNow &&
    isAddressEqual(indexed.l2Claim.l1Address, arbitrumNamesNow)
      ? indexed.l2Claim
      : null;
  const provable = indexedClaim ? indexed?.l2ClaimProvable : null;
  const visibleBy =
    l2ChainId() === ARBITRUM_CHAIN_ID &&
    indexedClaim &&
    Number.isSafeInteger(indexedClaim.timestamp) &&
    indexedClaim.timestamp > 0 &&
    indexedClaim.timestamp <= Date.now() / 1000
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
  // The zero address as a delegate means the ARB isn't delegated.
  const delegatedToArbitrum =
    ownDelegation &&
    arbitrum &&
    arbitrum !== zeroAddress &&
    !arbitrumIsWallet &&
    isAddressEqual(ownDelegation.delegatesTo, arbitrum)
      ? ownDelegation.balance
      : undefined;
  const alreadyDelegated =
    delegatedToArbitrum !== undefined && delegatedToArbitrum > BigInt(0);

  return {
    draft,
    pair,
    mappings,
    status,
    arbitrumIsWallet,
    ethereumIsWallet,
    badgeStatus,
    mode,
    inputOpen,
    setChoosingSource,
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
    safe: { ethereumOwners, owners, ownersLoading, ownersError, refetchOwners },
    power: { votingPower, ownVotes, todayVotes, sourceHeld },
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
