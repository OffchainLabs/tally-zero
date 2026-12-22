import { useRef } from "react";
import {
  concatHex,
  type Hex,
  isAddressEqual,
  keccak256,
  recoverTypedDataAddress,
} from "viem";
import {
  useAccount,
  useConfig,
  useSendTransaction,
  useWriteContract,
} from "wagmi";
import { getAccount, getWalletClient } from "wagmi/actions";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import { shortenAddress } from "@/lib/format-utils";
import * as ballot from "@/lib/l1-voting/later-vote";

import type { PendingStep } from "./pending-step";
import * as steps from "./pending-step";
import type { VoteRun } from "./run-vote";
import { missingStep, VoteBlockedError, type VoteChain } from "./vote-chain";
import type { ReadyVote } from "./VoteSteps";

const promptBusy =
  "Another wallet request is in progress. Check it before continuing.";

export function useVoteWallet(chainId: number) {
  const { connector, isConnected } = useAccount();
  // While connecting another wallet, Wagmi may still expose the previous connector.
  const connectorUid = isConnected ? connector?.uid : undefined;
  const { ensure, isWrongNetwork } = useEnsureChain(chainId);
  const { sendTransactionAsync } = useSendTransaction();
  const config = useConfig();
  const { writeContractAsync } = useWriteContract();
  const lastVote = useRef<{
    voteKey: string;
    hash: Hex;
    support: number;
  } | null>(null);
  return {
    connector,
    connectorUid,
    isConnected,
    ensure,
    isWrongNetwork,
    config,
    sendTransactionAsync,
    writeContractAsync,
    lastVote,
  };
}

/** Sign and send against the account and connector that started this run. */
export function createVoteWallet(run: VoteRun, chain: VoteChain) {
  const { address, chainId, delegate, voter, deployment, queues, choice } = run;
  const { connector, connectorUid, config, lastVote } = run.wallet;
  const { recover, otherClaim, keys, proofKey, voteKey, slots } = run.scope;

  // The wallet can leave Ethereum after ensure(), including during consent
  // or a receipt wait. Bind the prompt to the connector that began the run.
  const account = { account: address, connector, chainId };
  function prompt<T>(slot: string, from: ReadyVote, request: () => Promise<T>) {
    return steps.promptOnce(slot, async () => {
      if (connector && (await connector.getChainId()) !== chainId)
        throw new VoteBlockedError(
          "The wallet changed networks. Review the vote and try again."
        );
      chain.checkPlan(from);
      if (run.authorizing && !run.consentIsCurrent())
        throw new VoteBlockedError(
          "Review the pairing and confirm the voting wallet again."
        );
      return request();
    });
  }

  function checkPending(kind: PendingStep["kind"], from: ReadyVote) {
    const existing = recover(
      kind === "proofs" ? from.assertionHash : undefined
    );
    if (existing && (!queues || !existing.queued || otherClaim(existing))) {
      run.setPending(existing);
      throw new VoteBlockedError(
        "An earlier transaction is pending. Check it before continuing."
      );
    }
    if (queues && !run.resend && existing) run.pauseQueue(existing);
    if (
      queues &&
      run.resend &&
      (existing?.kind !== kind ||
        existing.hash !== run.pending?.hash ||
        (kind === "vote" && existing.support !== choice))
    )
      run.pauseQueue(existing);
    return existing;
  }

  // A wallet may sign the same claim differently on retry. Identify the ordered
  // calls before signing, using an empty signature only for this local digest.
  function checkedProofId(from: ReadyVote, call?: ballot.EncodedTx) {
    const tx = from.signer
      ? ballot.proofTransaction(deployment, from, delegate, voter, "0x")
      : call;
    if (!tx) throw new VoteBlockedError(missingStep);
    const id = keccak256(concatHex([tx.to, tx.data]));
    if (chain.proofMined(from.assertionHash, id))
      throw new VoteBlockedError(missingStep);
    return id;
  }

  async function sign(v: ReadyVote) {
    // Only the delegate's own key can sign (claimL1AddressBySig recovers it), and only
    // with ECDSA: a contract wallet's signature would revert.
    if (!v.signer || !isAddressEqual(v.signer, address) || queues)
      throw new VoteBlockedError(
        `${shortenAddress(delegate)} has to sign for ${shortenAddress(voter)} on this proposal. Send ${shortenAddress(delegate)} the signing link from this panel.`
      );
    const approved = !run.authorizing || (await run.verifyConsent());
    chain.checkPlan(v);
    if (!approved)
      throw new VoteBlockedError(
        "The current pairing changed or could not be checked. Review it before signing."
      );
    // Resolving the provider can pause. Finish that work before the last
    // checks and sign directly on the pinned client without another lookup.
    const signer = await getWalletClient(config, account);
    chain.checkPlan(v);
    checkPending("proofs", v);
    checkedProofId(v);
    run.setRow("sign", "wallet");
    const { l1ChainId, stateMirror } = deployment;
    const { assertionHash } = v;
    const claim = ballot.claimTypedData(
      l1ChainId,
      stateMirror,
      assertionHash,
      voter
    );
    const value = await prompt(proofKey(assertionHash), v, () => {
      const active = getAccount(config);
      if (
        !active.isConnected ||
        active.connector?.uid !== connectorUid ||
        active.address !== address ||
        active.chainId !== chainId
      )
        throw new VoteBlockedError(
          "The wallet changed. Review the vote and try again."
        );
      return signer.signTypedData({ ...claim, account: address });
    });
    if (!value) throw new VoteBlockedError(promptBusy);
    const recovered = await recoverTypedDataAddress({
      ...claim,
      signature: value,
    }).catch(() => null);
    run.assertCurrent();
    if (!recovered || !isAddressEqual(recovered, address))
      throw new VoteBlockedError(
        "This signature isn't from this address's own key, so Ethereum would reject it. A smart wallet has to pair on Arbitrum One instead, which applies to later proposals, not this one."
      );
    run.setRow("sign", "done");
    return { assertionHash, value };
  }

  async function sendOnce(
    from: ReadyVote,
    ...[kind, tx]: ["vote"] | ["proofs" | "claim", ballot.EncodedTx]
  ) {
    chain.checkPlan(from);
    const callId = kind === "proofs" ? checkedProofId(from, tx) : undefined;
    if (kind === "vote" && lastVote.current?.voteKey === voteKey)
      return lastVote.current;
    if (kind === "claim") {
      const hash = chain.previousClaim(from.head);
      if (hash) return { hash, support: choice };
    }
    const existing = checkPending(kind, from);
    run.setRow(kind, "wallet");
    const slot = kind === "proofs" ? proofKey(from.assertionHash) : keys[kind];
    const entry = await prompt(slot, from, async () => {
      const hash = tx
        ? await run.wallet.sendTransactionAsync({ ...tx, ...account })
        : await run.wallet.writeContractAsync({
            ...account,
            address: deployment.governor,
            abi: L1ArbitrumGovernorAbi,
            functionName: "castVote",
            args: [run.proposal, choice],
          });
      const details = {
        hash,
        queued: queues,
        support: choice,
        proposal: run.proposal.toString(),
      };
      const sent: PendingStep =
        kind === "proofs"
          ? { ...details, kind, assertionHash: from.assertionHash, callId }
          : kind === "claim"
            ? { ...details, kind, delegate, replaced: from.l1Claim?.replaces }
            : { ...details, kind };
      // Persist before releasing the prompt, even if its panel unmounted.
      if (existing?.kind === "proofs" && kind === "proofs")
        run.settle(existing);
      for (const target of slots(sent)) steps.savePending(target, sent);
      return sent;
    });
    if (!entry) throw new VoteBlockedError(promptBusy);
    run.assertCurrent();
    if (queues) run.pauseQueue(entry, from);
    run.setPending(entry);
    run.setRow(kind, "confirming", entry.hash);
    const receipt = await chain.waitForStep(entry);
    const minedTx = { hash: receipt.transactionHash, support: entry.support };
    if (kind === "vote") lastVote.current = { voteKey, ...minedTx };
    return minedTx;
  }

  return { sign, sendOnce };
}
