"use client";

import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import {
  type Address,
  createPublicClient,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
} from "viem";
import { useAccount, usePublicClient } from "wagmi";

import {
  isLocalChainsEnabled,
  l1VotingChainId,
  LOCAL_L2_RPC_URL,
} from "@/config/chains";
import {
  useArbitrumCode,
  useClaim,
  useL1Pairing,
  useSuggestedDelegates,
} from "@/hooks/use-l1-pairing";
import { useRpcSettings } from "@/hooks/use-rpc-settings";
import { readLaterVote } from "@/lib/l1-voting/later-vote";
import { signsWithOwnKey } from "@/lib/l1-voting/pairing";
import type { PinnedDeployment } from "@/lib/l1-voting/trust";

import { useSigningLink } from "./SigningLink";
import { observeVoteHead, useVoteRunner } from "./use-vote-runner";
import { useVotingPower } from "./use-voting-power";
import { blockerIsFinal } from "./VoteStatus";

export type L1VotePanelProps = {
  proposalId: string;
  governorAddress: string;
  deployment: PinnedDeployment | null | undefined;
  /** Set when the page has not confirmed the proposal's content on Ethereum. */
  blockedReason?: string | null;
  /** blockedReason is a check still running, not a failure: shown as loading, voting still waits. */
  blockedPending?: boolean;
};

/** Arbitrum One from the RPC settings (an archive node), or the local testnode's, and its chain. */
function useArbitrumClient() {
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
  // An RPC on another chain reads empty storage, which looks like no voting power: ask it once.
  const chain = useQuery({
    queryKey: ["l1-voting", "l2-chain-id", url],
    queryFn: () => client!.getChainId(),
    enabled: !!client,
    staleTime: Infinity,
  });
  return { client, url, chain };
}

// The Change box keeps its content over a reload, per account, ballot and signing link: a pick
// never reaches another account or proposal, and never overrides a link opened later.
const pickPrefix = (chainId: number, account: Address | undefined) =>
  `l1-vote-pick:${chainId}:${account}:`.toLowerCase();
function readPick(key: string) {
  try {
    const value = sessionStorage.getItem(key);
    return value && isAddress(value) ? value : "";
  } catch {
    return "";
  }
}
function savePick(key: string, value: string) {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {}
}
function dropPicks(prefix: string) {
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith(prefix)) sessionStorage.removeItem(key);
  } catch {}
}

export function useVotePanel({
  proposalId,
  governorAddress,
  deployment,
  blockedReason,
}: L1VotePanelProps) {
  const { address, isConnected, connector } = useAccount();
  // The settings sheet renders only in dev mode, read the same way SettingsSheet reads it.
  const searchParams = useSearchParams();
  const isDevMode = Array.from(searchParams.entries()).some(
    ([key, value]) => key.toLowerCase() === "devmode" && value === "true"
  );
  const chainId = l1VotingChainId();
  const l1 = usePublicClient({ chainId });
  // The URL keys the reads, so a new Arbitrum RPC from the settings reads again at once.
  const { client, url: l2Url, chain } = useArbitrumClient();
  const l2ChainId = chain.data;
  const l2 =
    chain.isSuccess && l2ChainId === deployment?.l2ChainId ? client : undefined;

  const [choosingDelegate, setChoosingDelegate] = useState(false);
  // What the Change box held when it opened. Closing it on something that isn't an address puts
  // that back, so the vote doesn't fall back to votes the voter didn't pick.
  const [openedWith, setOpenedWith] = useState("");

  const { activeSignLink, authorizeFor, dismissSignLink } = useSigningLink(
    address,
    searchParams
  );
  // The voter opened its own signing link (a reload, or a new tab): the link's delegate is its
  // choice until it pairs on Ethereum. Only a preselection; the reads decide what is offered.
  const signLinkDelegate =
    activeSignLink &&
    address &&
    isAddressEqual(activeSignLink.voter, address) &&
    !isAddressEqual(activeSignLink.delegate, address)
      ? activeSignLink.delegate
      : null;
  const governorMismatch =
    !!deployment &&
    !isAddressEqual(governorAddress as Address, deployment.governor);

  // The delegate this address votes for: the one it claimed on Ethereum, else itself, unless the
  // voter names another.
  const claim = useClaim(l1, deployment, "l1", address);
  const { data: linkedDelegate, refetch: refetchClaim } = claim;
  // What the Change box holds. The saved pick is read once Ethereum says this account names
  // nobody. A delegate named there ends every pick of the account, so none comes back if that
  // claim is cleared later.
  const pickKey =
    pickPrefix(chainId, address) +
    [governorAddress, proposalId, signLinkDelegate].join(":").toLowerCase();
  const [pickState, setPickState] = useState<{
    key: string;
    input: string | null;
  }>({ key: pickKey, input: null });
  let pick =
    pickState.key === pickKey ? pickState : { key: pickKey, input: null };
  if (pick.input === null && linkedDelegate !== undefined)
    pick = { key: pickKey, input: linkedDelegate ? "" : readPick(pickKey) };
  if (pick !== pickState) setPickState(pick);
  const delegateInput = pick.input ?? "";
  // Only a full address or an emptied box is saved: half-typed text is gone after a reload.
  const setDelegateInput = (input: string) => {
    setPickState({ key: pickKey, input });
    if (input === "" || isAddress(input)) savePick(pickKey, input);
  };
  useEffect(() => {
    if (linkedDelegate) dropPicks(pickPrefix(chainId, address));
  }, [linkedDelegate, chainId, address]);
  const typedDelegate = isAddress(delegateInput)
    ? getAddress(delegateInput)
    : null;
  // An address that already names a delegate on Ethereum votes for that delegate, and changing it
  // happens on the registration page, not here. Until the L1 claim is read the delegate is
  // unknown, and a failed first read leaves it unknown: guessing the voter itself would offer to
  // re-pair an address that names a Safe. A later read that fails keeps the claim read before
  // it, so a run in the wallet and a recorded vote stay on screen.
  // The Change box is open on something that isn't an address: the reads stay on the fallback
  // delegate, so the vote waits instead of going out with votes the voter didn't pick.
  const typedInvalid =
    choosingDelegate &&
    !linkedDelegate &&
    delegateInput !== "" &&
    !typedDelegate;
  // A contract on Ethereum (a Safe, not an EIP-7702 account) queues each transaction for its
  // owners instead of sending it, so the run sends one step and waits for the chain.
  // Unknown until it settles: the vote button waits, and a failed read is shown, not guessed.
  const code = useQuery({
    queryKey: ["l1-voting", "l1-code", chainId, address],
    queryFn: async () =>
      !signsWithOwnKey(await l1!.getCode({ address: address! })),
    enabled: !!l1 && !!address,
    staleTime: Infinity,
  });
  const { data: voterIsContract, status: codeStatus } = code;
  // The connected address is a contract (a Safe) on Arbitrum One, whatever it names there and
  // whoever's voting power it picked. The pairing read shares this read. One that never answered
  // changes nothing.
  const { data: ownArbitrumCode } = useArbitrumCode(l2, address);
  const arbitrumContract = !authorizeFor && !signsWithOwnKey(ownArbitrumCode);
  // That contract has no code on Ethereum: a Safe lives on one chain, so its owners don't control
  // this address there, and its votes go through the Ethereum wallet it names instead. A contract
  // on both chains gets the usual header. Until the code read settles, neither is shown.
  const arbitrumContractSelf =
    arbitrumContract && codeStatus === "success" && !voterIsContract;
  const arbitrumContractUnknown = arbitrumContract && codeStatus !== "success";
  // Not known to be a contract on Ethereum too: nothing tells it to pair with itself, and the
  // panel stays on its own voting power, with no vote steps, Change box or signing link.
  const maybeArbitrumOnly = arbitrumContractSelf || arbitrumContractUnknown;
  const forDelegate: Address | null =
    authorizeFor || maybeArbitrumOnly
      ? (address ?? null)
      : linkedDelegate === undefined
        ? null
        : (linkedDelegate ??
          typedDelegate ??
          signLinkDelegate ??
          address ??
          null);
  // The voter's own signing link chose the delegate: nothing on Ethereum or in the Change box did.
  const delegateFromLink =
    !maybeArbitrumOnly &&
    linkedDelegate === null &&
    !typedDelegate &&
    !!signLinkDelegate;
  // Authorizing, the connected EOA delegate proves for another Ethereum address.
  const voter: Address | undefined = authorizeFor ?? address;

  // Both sides of the pairing, read now: for a linked delegate, on Arbitrum One it has to name
  // this address too (or sign for it); before the snapshot locks, what voting will need.
  const pairingQuery = useL1Pairing({
    l1,
    l2,
    deployment,
    arbitrum: forDelegate,
    ethereum: voter,
  });
  const {
    data: pairing,
    error: pairingError,
    refetch: refetchPairing,
  } = pairingQuery;
  // A read that fails is not part of the key: it changes nothing the delegate ticked for, and
  // verifyConsent reads the pairing again right before the signature.
  const consentKey = JSON.stringify([
    address,
    isConnected && connector?.uid,
    authorizeFor,
    pairing?.arbitrumNames,
    pairing?.arbitrumSigns,
    !!pairing,
  ]);
  const [consent, setConsent] = useState({ key: consentKey, checked: false });
  if (consent.key !== consentKey)
    setConsent({ key: consentKey, checked: false });
  const voterChecked = consent.checked && consent.key === consentKey;
  const ownVotes =
    !authorizeFor &&
    !!forDelegate &&
    !!voter &&
    isAddressEqual(forDelegate, voter);
  // Until the pairing read answers, what this address names on Arbitrum One is unknown: a
  // contract's pairing blocker waits for it instead of asking this address to name itself.
  const ownPairingUnknown = ownVotes && !pairing;

  const stopReason =
    deployment === null
      ? "L1 voting is not deployed on this network."
      : governorMismatch
        ? "This page's governor is not the L1 voting governor this site knows, so voting is disabled."
        : deployment &&
            l2ChainId !== undefined &&
            l2ChainId !== deployment.l2ChainId
          ? `The Arbitrum RPC this site reads from serves chain ${l2ChainId}, not Arbitrum One (chain ${deployment.l2ChainId}), so voting is disabled.`
          : (blockedReason ?? null);

  const { delegates: suggested, powers: suggestedPowers } =
    useSuggestedDelegates(
      deployment && !stopReason && linkedDelegate === null
        ? address
        : undefined,
      l2,
      deployment
    );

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
  const runner = useVoteRunner({
    chainId,
    l1: ready ? l1 : undefined,
    l2,
    deployment,
    proposalId,
    address,
    forDelegate,
    voter,
    voterIsContract,
    authorizing: !!authorizeFor,
    consent: authorizeFor ? consent : undefined,
    refreshClaim: () => void refetchClaim(),
    verifyConsent: async () => {
      if (!voterChecked || !pairing?.arbitrumSigns || pairingError)
        return false;
      const [arb, eth, code, ethereumCode] = await refetchPairing();
      return (
        arb.isSuccess &&
        eth.isSuccess &&
        code.isSuccess &&
        ethereumCode?.isSuccess === true &&
        arb.data === pairing.arbitrumNames &&
        signsWithOwnKey(code.data) &&
        signsWithOwnKey(ethereumCode.data)
      );
    },
    read,
  });
  const { running, queued, pending, reconcileVote } = runner;
  const {
    data: vote,
    dataUpdatedAt,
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
    queryFn: async () => {
      const preview = await read(forDelegate!, voter!);
      observeVoteHead(chainId, preview.head);
      return preview;
    },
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

  // A vote can mine between visits. The blocked panel has no submit button,
  // so check the saved hash here without entering the wallet flow.
  const checkReceipt = useEffectEvent(() => {
    if (vote) void reconcileVote(vote);
  });
  useEffect(() => {
    if (!ready || running || !vote) return;
    observeVoteHead(chainId, vote.head);
    if (vote.status === "blocked" && vote.blocker.code === "ALREADY_VOTED")
      checkReceipt();
  }, [chainId, l1, ready, running, vote, dataUpdatedAt, pending, queued]);

  const power = useVotingPower(
    vote,
    forDelegate,
    stopReason || !l1 ? undefined : l2,
    l2Url,
    deployment
  );
  return {
    address,
    isDevMode,
    isConnected,
    chainId,
    chain,
    activeSignLink,
    authorizeFor,
    dismissSignLink,
    claim,
    forDelegate,
    delegateFromLink,
    voter,
    pairingQuery,
    voterChecked,
    checkVoter: (checked: boolean) => setConsent({ key: consentKey, checked }),
    ownVotes,
    arbitrumContractSelf,
    maybeArbitrumOnly,
    arbitrumContractUnknown,
    ownPairingUnknown,
    code,
    stopReason,
    typedInvalid,
    runner,
    vote,
    readError,
    refetch,
    power,
    picker: {
      linked: !!linkedDelegate,
      brokenLink:
        pairing?.status === "broken"
          ? { names: pairing.arbitrumNames, signs: pairing.arbitrumSigns }
          : null,
      signsPerSnapshot: pairing?.status === "signing",
      open: choosingDelegate,
      disabled: running,
      input: delegateInput,
      suggested,
      suggestedPowers,
      onToggle: () => {
        if (!choosingDelegate) setOpenedWith(delegateInput);
        else if (typedInvalid) setDelegateInput(openedWith);
        setChoosingDelegate((o) => !o);
      },
      onInput: setDelegateInput,
      onPick: (delegate: Address) => {
        setDelegateInput(delegate);
        setChoosingDelegate(false);
      },
    },
  };
}
