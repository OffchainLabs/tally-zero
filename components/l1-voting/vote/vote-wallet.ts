import { useRef } from "react";
import {
  BaseError,
  compactSignatureToSignature,
  concatHex,
  type Hex,
  isAddressEqual,
  keccak256,
  numberToHex,
  parseCompactSignature,
  parseSignature,
  recoverTypedDataAddress,
  serializeSignature,
  size,
} from "viem";
import {
  useAccount,
  useConfig,
  useSendTransaction,
  useWriteContract,
} from "wagmi";
import { getAccount, getConnectorClient, getWalletClient } from "wagmi/actions";

import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { useEnsureChain } from "@/hooks/use-ensure-chain";
import { shortenAddress } from "@/lib/format-utils";
import * as ballot from "@/lib/l1-voting/later-vote";

import * as steps from "./pending-step";
import { type PendingStep, promptBusy } from "./pending-step";
import type { VoteRun } from "./run-vote";
import {
  missingStep,
  stopped,
  VoteBlockedError,
  type VoteChain,
} from "./vote-chain";
import type { ReadyVote } from "./VoteSteps";

const CURVE_ORDER = BigInt(
  "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"
);

/** A wallet's signature in the one form the mirror takes: 65 bytes, a low s, 27 or 28 at the end. */
function mirrorSignature(value: Hex) {
  const { r, s, yParity } =
    size(value) === 64
      ? compactSignatureToSignature(parseCompactSignature(value))
      : parseSignature(value);
  const high = BigInt(s) > CURVE_ORDER / BigInt(2);
  return serializeSignature({
    r,
    s: high ? numberToHex(CURVE_ORDER - BigInt(s), { size: 32 }) : s,
    yParity: high ? 1 - yParity! : yParity!,
  });
}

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
  function checkPrompt(from: ReadyVote) {
    chain.checkPlan(from);
    const active = getAccount(config);
    if (
      !active.isConnected ||
      active.isReconnecting ||
      active.connector?.uid !== connectorUid ||
      !active.address ||
      !isAddressEqual(active.address, address) ||
      active.chainId !== chainId
    )
      throw new VoteBlockedError(
        "The wallet changed. Review the vote and try again."
      );
    if (run.authorizing && !run.consentIsCurrent())
      throw new VoteBlockedError(
        "Review the pairing and confirm the voting wallet again."
      );
  }

  function prompt<T>(
    slot: string,
    check: () => void,
    request: () => Promise<T>
  ) {
    return steps.promptOnce(slot, async () => {
      if (connector && (await connector.getChainId()) !== chainId)
        throw new VoteBlockedError(
          "The wallet changed networks. Review the vote and try again."
        );
      check();
      try {
        return await request();
      } catch (error) {
        // A guard failure wrapped by Viem must still stop the step retry loop.
        if (error instanceof BaseError) {
          const blocked = error.walk(
            (cause) => cause === stopped || cause instanceof VoteBlockedError
          );
          if (blocked) throw blocked;
        }
        throw error;
      }
    });
  }

  // Wagmi resolves the provider and Viem reads the chain again after the
  // mutation starts. Guard the resulting RPC calls on this request only.
  function transactionAccount(check: () => void) {
    async function getClient() {
      const client = await getConnectorClient(config, account);
      check();
      const request = new Proxy(client.request, {
        apply(target, thisArg, args) {
          check();
          return Reflect.apply(target, thisArg, args);
        },
      });
      return { ...client, request };
    }
    return { ...account, connector: connector && { ...connector, getClient } };
  }

  function checkPending(
    kind: PendingStep["kind"],
    from: ReadyVote,
    callId?: Hex
  ) {
    const existing = recover(
      kind === "proofs" ? from.assertionHash : undefined
    );
    if (existing && (!queues || !existing.queued || otherClaim(existing))) {
      run.setPending(existing);
      throw new VoteBlockedError(
        "An earlier transaction is pending. Check it before continuing."
      );
    }
    if (!queues) return existing;
    if (!run.resend && existing) run.pauseQueue(existing);
    if (
      run.resend &&
      (existing?.kind !== kind ||
        existing.hash !== run.pending?.hash ||
        (kind === "vote" && existing.support !== choice))
    )
      run.pauseQueue(existing);
    if (
      existing?.kind === "proofs" &&
      (!existing.callId || existing.callId !== callId)
    )
      throw new VoteBlockedError(
        "Could not verify that these calls match the queued proof. Check your wallet's queue. If its owners rejected it, mark it rejected and review the updated steps."
      );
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
    const value = await prompt(
      proofKey(assertionHash),
      () => checkPrompt(v),
      () => signer.signTypedData({ ...claim, account: address })
    );
    if (!value) throw new VoteBlockedError(promptBusy);
    // Check the bytes that are sent, not the wallet's own form of them.
    const checked = await (async () => {
      const signature = mirrorSignature(value);
      const recovered = await recoverTypedDataAddress({ ...claim, signature });
      return isAddressEqual(recovered, address) ? signature : null;
    })().catch(() => null);
    run.assertCurrent();
    if (!checked)
      throw new VoteBlockedError(
        "This signature isn't from this address's own key, so Ethereum would reject it. A smart wallet has to pair on Arbitrum One instead, which applies to later proposals, not this one."
      );
    run.setRow("sign", "done");
    return { assertionHash, value: checked };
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
    // Another panel can settle or dismiss the queue during wallet preflight.
    const check = () => {
      checkPrompt(from);
      return checkPending(kind, from, callId);
    };
    const existing = check();
    run.setRow(kind, "wallet");
    const slot = kind === "proofs" ? proofKey(from.assertionHash) : keys[kind];
    const entry = await prompt(slot, check, async () => {
      const sender = transactionAccount(check);
      const hash = tx
        ? await run.wallet.sendTransactionAsync({ ...tx, ...sender })
        : await run.wallet.writeContractAsync({
            ...sender,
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
