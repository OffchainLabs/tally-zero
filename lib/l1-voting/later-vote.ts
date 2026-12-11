// What a later voter still needs before voting on an L1 voting proposal, read from the user's own
// RPCs. "Later" means after the first vote: the first voter's script checkpoints an assertion,
// proves the shared values (header, token root, total delegation, excluded votes) and locks the
// snapshot. Everyone after that only proves their own delegate against the locked assertion:
// steps 4 to 6 of "L1 Voting User Flow" in ArbitrumFoundation/governance docs/l1-voting.md, as
// proveAndVote in OffchainLabs/l1-voting-tooling does them.
//
// Every transaction is encoded here, against the pinned deployment. No address, calldata or text
// comes from the indexer.

import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddressEqual,
  parseAbi,
  type PublicClient,
  zeroAddress,
  zeroHash,
} from "viem";

import { DelegateMappingAbi } from "@/data/abis/DelegateMappingAbi";
import { L1ArbitrumGovernorAbi } from "@/data/abis/L1ArbitrumGovernorAbi";
import { L2StateMirrorAbi } from "@/data/abis/L2StateMirrorAbi";
import {
  getAccountProof,
  getCheckpointProofs,
  getStorageProof,
  mappingSlot,
  UnprovableError,
} from "@/lib/l1-voting/l2-proofs";

/** The addresses a later vote sends to. All of them come from the pinned deployment. */
export interface LaterVoteDeployment {
  l1ChainId: number;
  governor: Address;
  stateMirror: Address;
  l1DelegateMapping: Address;
  multicall3: Address;
}

export interface LaterVoteDeps {
  l1: PublicClient;
  /** Arbitrum One. Must serve state from the snapshot's block, up to about 35 days back. */
  l2: PublicClient;
  deployment: LaterVoteDeployment;
}

export interface LaterVoteInput {
  proposalId: bigint;
  /** The Arbitrum One delegate whose voting power is cast. */
  delegate: Address;
  /** The Ethereum address that votes. */
  l1Voter: Address;
}

/** OpenZeppelin ProposalState, by index. */
export const PROPOSAL_STATES = [
  "Pending",
  "Active",
  "Canceled",
  "Defeated",
  "Succeeded",
  "Queued",
  "Expired",
  "Executed",
] as const;

/** What `CLOSED` names when voting ended before anyone cast the first vote. */
export const ENDED_UNLOCKED = "Ended with no first vote";

export type LaterVoteBlocker =
  | { code: "NOT_STARTED"; snapshotBlock: bigint }
  | { code: "ALREADY_VOTED" }
  | { code: "CLOSED"; state: string }
  /** Active, but no first vote yet: the snapshot is not locked. */
  | { code: "NOT_LOCKED" }
  | { code: "OTHER_L1_ADDRESS"; registered: Address }
  | { code: "NO_VOTING_POWER"; l2Block: bigint }
  /**
   * The delegate's Arbitrum One claim, as of the snapshot, doesn't name this voter: a contract
   * delegate that can't sign, or a voting address separate from its delegate.
   */
  | {
      code: "NEEDS_L2_CLAIM";
      /** The Ethereum address the delegate's Arbitrum One claim named at the snapshot. */
      claimed: Address | null;
      /** The Ethereum address it names on Arbitrum One now, if that could be read. */
      claimedNow: Address | null;
      delegateIsContract: boolean;
      /** The delegate's voting power at the snapshot, read before the claim was checked. */
      votingPower: bigint;
      l2Block: bigint;
    }
  | { code: "L2_UNREADABLE"; l2Block: bigint; detail: string };

/** A mirror call this vote still needs, encoded. */
export interface ProofCall {
  kind: "votes" | "delegateMappingRoot" | "l1Address";
  callData: Hex;
}

export type LaterVote =
  | { status: "blocked"; blocker: LaterVoteBlocker; head: bigint }
  | {
      status: "ready";
      /** The L1 head the reads were made at, or after. */
      head: bigint;
      snapshotBlock: bigint;
      assertionHash: Hex;
      /** The Arbitrum One block the snapshot's assertion commits to. */
      l2Block: bigint;
      votingPower: bigint;
      proofCalls: ProofCall[];
      /**
       * The delegate must sign ClaimL1Address naming the voter for this assertion. Only an EOA
       * delegate can, and the signature names any Ethereum address, so `signer` (the delegate)
       * is the voter itself or another wallet.
       */
      needsSignature: boolean;
      signer: Address | null;
      /** Already on chain for this snapshot (by anyone): the delegate's votes, its L1 address. */
      votesProven: boolean;
      addressProven: boolean;
      /** The voter has yet to claim this delegate on Ethereum; `replaces` is its current claim. */
      l1Claim: { replaces: Address | null } | null;
    };

/** The read's result, or null if it reverts with the named custom error. */
async function nullIfReverts<T>(
  call: Promise<T>,
  errorName: string
): Promise<T | null> {
  try {
    return await call;
  } catch (error) {
    const revert =
      error instanceof BaseError &&
      error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (
      revert instanceof ContractFunctionRevertedError &&
      revert.data?.errorName === errorName
    )
      return null;
    throw error;
  }
}

/** No code, or an EIP-7702 delegation: either way the account signs with its own key. */
export function signsWithOwnKey(code: Hex | undefined): boolean {
  return !code || code === "0x" || code.toLowerCase().startsWith("0xef0100");
}

const message = (error: unknown) =>
  error instanceof BaseError
    ? error.shortMessage
    : error instanceof Error
      ? error.message
      : String(error);

export async function readLaterVote(
  deps: LaterVoteDeps,
  input: LaterVoteInput
): Promise<LaterVote> {
  const { l1, l2, deployment } = deps;
  const { proposalId, delegate, l1Voter } = input;
  const governor = {
    address: deployment.governor,
    abi: L1ArbitrumGovernorAbi,
  } as const;
  const mirror = {
    address: deployment.stateMirror,
    abi: L2StateMirrorAbi,
  } as const;

  const [head, stateIndex, snapshotBlock, deadline, locked, voted] =
    await Promise.all([
      l1.getBlockNumber(),
      // The governor's state() calls quorum(), which reverts (the mirror's NoAssertionCheckpoint)
      // for a proposal whose voting ended with no first vote. Fall back to the blocks below.
      l1
        .readContract({
          ...governor,
          functionName: "state",
          args: [proposalId],
        })
        .catch((error: unknown) => {
          if (
            error instanceof BaseError &&
            error.walk((e) => e instanceof ContractFunctionRevertedError)
          )
            return null;
          throw error;
        }),
      l1.readContract({
        ...governor,
        functionName: "proposalSnapshot",
        args: [proposalId],
      }),
      l1.readContract({
        ...governor,
        functionName: "proposalDeadline",
        args: [proposalId],
      }),
      l1.readContract({
        ...governor,
        functionName: "proposalSnapshotLocked",
        args: [proposalId],
      }),
      l1.readContract({
        ...governor,
        functionName: "hasVoted",
        args: [proposalId, l1Voter],
      }),
    ]);
  const blocked = (blocker: LaterVoteBlocker): LaterVote => ({
    status: "blocked",
    blocker,
    head,
  });
  const state =
    stateIndex === null
      ? head <= snapshotBlock
        ? "Pending"
        : head <= deadline && !locked
          ? "Active"
          : ENDED_UNLOCKED
      : (PROPOSAL_STATES[stateIndex] ?? `state ${stateIndex}`);
  if (state === "Pending")
    return blocked({ code: "NOT_STARTED", snapshotBlock });
  if (voted) return blocked({ code: "ALREADY_VOTED" });
  if (state !== "Active") return blocked({ code: "CLOSED", state });
  if (!locked) return blocked({ code: "NOT_LOCKED" });

  // Locked: the snapshot block is the checkpoint, and the first voter's lock needed the header and
  // token root proven, so only the delegate's own values can be missing.
  const assertionHash = await l1.readContract({
    ...mirror,
    functionName: "getAssertionHashAt",
    args: [snapshotBlock],
  });
  const [
    snapshot,
    tokenAddress,
    checkpointsSlot,
    mappingAddress,
    l1AddressSlot,
    provenVotes,
    registered,
    claimedOnL1,
  ] = await Promise.all([
    l1.readContract({
      ...mirror,
      functionName: "snapshotOf",
      args: [assertionHash],
    }),
    l1.readContract({ ...mirror, functionName: "l2TokenAddress" }),
    l1.readContract({ ...mirror, functionName: "l2DelegateCheckpointsSlot" }),
    l1.readContract({ ...mirror, functionName: "l2DelegateMappingAddress" }),
    l1.readContract({
      ...mirror,
      functionName: "l2DelegateMappingL1AddressSlot",
    }),
    nullIfReverts(
      l1.readContract({
        ...mirror,
        functionName: "getVotesAt",
        args: [delegate, snapshotBlock],
      }),
      "VotesNotProven"
    ),
    nullIfReverts(
      l1.readContract({
        ...mirror,
        functionName: "getL1AddressAt",
        args: [delegate, snapshotBlock],
      }),
      "L1AddressNotProven"
    ),
    l1.readContract({
      address: deployment.l1DelegateMapping,
      abi: DelegateMappingAbi,
      functionName: "claimed",
      args: [l1Voter],
    }),
  ]);
  const [, , l2Block, tokenRoot, mappingRoot] = snapshot;
  if (l2Block === BigInt(0) || tokenRoot === zeroHash)
    throw new Error(
      `The locked snapshot's assertion ${assertionHash} has no proven Arbitrum block; the first vote did not complete.`
    );

  if (registered && !isAddressEqual(registered, l1Voter))
    return blocked({ code: "OTHER_L1_ADDRESS", registered });

  const proofCalls: ProofCall[] = [];
  const mirrorCall = (kind: ProofCall["kind"], callData: Hex) =>
    proofCalls.push({ kind, callData });
  const unreadable = (error: unknown) =>
    blocked({ code: "L2_UNREADABLE", l2Block, detail: message(error) });

  // Step 4: the delegate's voting power at the snapshot.
  let votingPower: bigint;
  if (provenVotes !== null) {
    if (provenVotes === BigInt(0))
      return blocked({ code: "NO_VOTING_POWER", l2Block });
    votingPower = provenVotes;
  } else {
    try {
      const votes = await getCheckpointProofs(
        l2,
        tokenAddress,
        mappingSlot(checkpointsSlot, delegate),
        l2Block
      );
      votingPower = votes.value;
      mirrorCall(
        "votes",
        encodeFunctionData({
          abi: L2StateMirrorAbi,
          functionName: "proveVotes",
          args: [
            assertionHash,
            delegate,
            votes.lengthProof,
            votes.lastCheckpointProof,
          ],
        })
      );
    } catch (error) {
      if (error instanceof UnprovableError)
        return blocked({ code: "NO_VOTING_POWER", l2Block });
      return unreadable(error);
    }
  }

  // Step 5: the delegate's L1 address for this assertion. An EOA voting for itself signs. Anyone
  // else uses the delegate's Arbitrum One claim, proven as of the snapshot, when it names this
  // voter; failing that an EOA delegate can still sign for this voter (claimL1AddressBySig names
  // any address). A contract delegate can't sign, so it needs the claim.
  let signer: Address | null = null;
  if (!registered) {
    let delegateIsContract: boolean;
    try {
      delegateIsContract = !signsWithOwnKey(
        await l2.getCode({ address: delegate })
      );
    } catch (error) {
      return unreadable(error);
    }
    if (!delegateIsContract && isAddressEqual(delegate, l1Voter))
      signer = delegate;
    else {
      let claim: { value: bigint; proof: Hex[] } | null = null;
      try {
        claim = await getStorageProof(
          l2,
          mappingAddress,
          mappingSlot(l1AddressSlot, delegate),
          l2Block
        );
      } catch (error) {
        if (!(error instanceof UnprovableError)) return unreadable(error);
      }
      const claimed = claim
        ? getAddress(`0x${claim.value.toString(16).padStart(40, "0")}`)
        : null;
      if (claim && claimed && isAddressEqual(claimed, l1Voter)) {
        if (mappingRoot === zeroHash) {
          try {
            mirrorCall(
              "delegateMappingRoot",
              encodeFunctionData({
                abi: L2StateMirrorAbi,
                functionName: "proveDelegateMappingStorageRoot",
                args: [
                  assertionHash,
                  await getAccountProof(l2, mappingAddress, l2Block),
                ],
              })
            );
          } catch (error) {
            return unreadable(error);
          }
        }
        mirrorCall(
          "l1Address",
          encodeFunctionData({
            abi: L2StateMirrorAbi,
            functionName: "proveL1Address",
            args: [assertionHash, delegate, claim.proof],
          })
        );
      } else if (!delegateIsContract) {
        signer = delegate;
      } else {
        // The claim as it stands now, to tell a pairing made after the snapshot from none.
        const claimedNow = await l2
          .readContract({
            address: mappingAddress,
            abi: DelegateMappingAbi,
            functionName: "claimed",
            args: [delegate],
          })
          .then((a) => (a === zeroAddress ? null : getAddress(a)))
          .catch(() => null);
        return blocked({
          code: "NEEDS_L2_CLAIM",
          claimed,
          claimedNow,
          delegateIsContract,
          votingPower,
          l2Block,
        });
      }
    }
  }

  // Step 6: the voter names the delegate on Ethereum, once per address.
  const l1Claim = isAddressEqual(claimedOnL1, delegate)
    ? null
    : { replaces: claimedOnL1 === zeroAddress ? null : claimedOnL1 };

  return {
    status: "ready",
    head,
    snapshotBlock,
    assertionHash,
    l2Block,
    votingPower,
    proofCalls,
    needsSignature: signer !== null,
    signer,
    votesProven: provenVotes !== null,
    addressProven: registered !== null,
    l1Claim,
  };
}

const tokenVotesAbi = parseAbi([
  "function getVotes(address account) view returns (uint256)",
]);

/**
 * The delegate's voting power on Arbitrum One now, from the token the pinned mirror proves
 * against. Before the first vote locks the snapshot this is only a preview: the vote counts the
 * power at the snapshot's Arbitrum One block, which can differ.
 */
export async function readCurrentVotes(
  deps: Pick<LaterVoteDeps, "l1" | "l2"> & {
    deployment: Pick<LaterVoteDeployment, "stateMirror">;
  },
  delegate: Address
): Promise<bigint> {
  const token = await deps.l1.readContract({
    address: deps.deployment.stateMirror,
    abi: L2StateMirrorAbi,
    functionName: "l2TokenAddress",
  });
  return deps.l2.readContract({
    address: token,
    abi: tokenVotesAbi,
    functionName: "getVotes",
    args: [delegate],
  });
}

/** The EIP-712 ClaimL1Address payload L2StateMirror.claimL1AddressBySig verifies. */
export function claimTypedData(
  l1ChainId: number,
  stateMirror: Address,
  assertionHash: Hex,
  l1Address: Address
) {
  return {
    domain: {
      name: "L2StateMirror",
      version: "1",
      chainId: l1ChainId,
      verifyingContract: stateMirror,
    },
    types: {
      ClaimL1Address: [
        { name: "assertionHash", type: "bytes32" },
        { name: "l1Address", type: "address" },
      ],
    },
    primaryType: "ClaimL1Address",
    message: { assertionHash, l1Address },
  } as const;
}

export const multicall3Abi = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "function aggregate3(Call3[] calls) payable returns ((bool success, bytes returnData)[])",
]);

export interface EncodedTx {
  to: Address;
  data: Hex;
}

/**
 * The transaction that submits the vote's proofs, and the delegate's signed claim when there is
 * one: a mirror call alone, or several in one Multicall3 aggregate3 that reverts if any call
 * fails. Null when nothing is left to prove.
 */
export function proofTransaction(
  deployment: LaterVoteDeployment,
  vote: Extract<LaterVote, { status: "ready" }>,
  delegate: Address,
  l1Voter: Address,
  signature?: Hex
): EncodedTx | null {
  const calls = vote.proofCalls.map((c) => c.callData);
  if (vote.needsSignature) {
    if (!signature) return null;
    calls.push(
      encodeFunctionData({
        abi: L2StateMirrorAbi,
        functionName: "claimL1AddressBySig",
        args: [vote.assertionHash, delegate, l1Voter, signature],
      })
    );
  }
  if (calls.length === 0) return null;
  if (calls.length === 1)
    return { to: deployment.stateMirror, data: calls[0]! };
  return {
    to: deployment.multicall3,
    data: encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [
        calls.map((callData) => ({
          target: deployment.stateMirror,
          allowFailure: false,
          callData,
        })),
      ],
    }),
  };
}

/** DelegateMapping.claim(delegate) on Ethereum, sent by the voter. */
export function l1ClaimTransaction(
  deployment: LaterVoteDeployment,
  delegate: Address
): EncodedTx {
  return {
    to: deployment.l1DelegateMapping,
    data: encodeFunctionData({
      abi: DelegateMappingAbi,
      functionName: "claim",
      args: [delegate],
    }),
  };
}

/** The steps the wallet will be asked for, in order, for the UI and the run. */
export type VoteStepKind = "sign" | "proofs" | "claim" | "vote";

export function voteSteps(
  vote: Extract<LaterVote, { status: "ready" }>
): VoteStepKind[] {
  const steps: VoteStepKind[] = [];
  if (vote.needsSignature) steps.push("sign");
  if (vote.proofCalls.length > 0 || vote.needsSignature) steps.push("proofs");
  if (vote.l1Claim) steps.push("claim");
  steps.push("vote");
  return steps;
}
