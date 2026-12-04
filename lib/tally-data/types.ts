import type { TallyDelegate } from "@/types/tally-delegate";

export type TallyDelegateProfile = TallyDelegate & {
  knownLabel: string | null;
};

export type TallyDelegateSummary = {
  address: string;
  ens: string | null;
  name: string | null;
  picture: string | null;
  knownLabel: string | null;
  displayName: string | null;
};

export type TallyDelegateSearchResult = TallyDelegateSummary & {
  votesCount: string;
  delegatorsCount: number;
  isPrioritized: boolean;
};

export type TallyDelegateListItem = TallyDelegateSearchResult & {
  address: `0x${string}`;
  votingPower: string;
  lastChangeBlock: number;
};

export type TallyDelegateListResult = {
  delegates: TallyDelegateListItem[];
  totalVotingPower: string;
  totalSupply: string;
};

export type TallyDelegateCountResult = {
  totalCount: number;
  totalVotingPower: string;
  totalSupply: string;
};

export type DelegateSortField = "votingPower" | "address" | "random";

export type DelegatePageParams = {
  minVotingPower?: string;
  query?: string;
  exclude?: string[];
  limit: number;
  offset: number;
  sort?: DelegateSortField;
  dir?: "asc" | "desc";
  seed?: string;
};

export type DelegateCountParams = {
  minVotingPower?: string;
  query?: string;
  exclude?: string[];
};

export type TallyElectionCandidate = {
  address: string;
  name: string;
  title: string | null;
  twitter: string | null;
  type: string | null;
  representative: string | null;
  motivation: string | null;
  experience: string | null;
  skills: unknown;
  projects: string | null;
  country: string | null;
  registeredAt: string | null;
  message: string | null;
  signatureHash: string | null;
  /**
   * The election this registration was for, when known. The static export
   * carries it (scripts/assign-candidate-elections.ts); a record from the
   * indexer does not, and is placed by `registeredAt` instead.
   */
  electionIndex?: number | null;
};

export type TallyCandidateSummary = {
  address: string;
  name: string;
  title: string | null;
  type: string | null;
};

export type TallyDelegateVote = {
  proposalId: string;
  governorAddress: string;
  support: 0 | 1 | 2;
  weight: string;
  blockNumber: number;
};

export type TallyProposalDelegateVote = TallyDelegateVote & {
  voter: string;
  /**
   * Whose voting power was cast. The voter itself on Arbitrum One; on the L1
   * voting governor, the L2 delegate the L1 voting address is registered to.
   * Optional because an older indexer deployment does not serve it.
   */
  delegate?: string;
};

export type TallyProposalVoter = TallyProposalDelegateVote & {
  display: TallyAddressDisplayRecord;
};

export type TallyProposalVoteSupport = 0 | 1 | 2;

export type TallyProposalSupportSummary = {
  voterCount: number;
  weight: string;
};

export type TallyProposalVoteSummary = {
  for: TallyProposalSupportSummary;
  against: TallyProposalSupportSummary;
  abstain: TallyProposalSupportSummary;
  totalCount: number;
};

/** One proposal's vote summary in the aggregated response */
export type TallyProposalVoteSummaryEntry = {
  proposalId: string;
  governorAddress: string;
  voteSummary: TallyProposalVoteSummary;
};

/** The indexer's governor kinds */
export type IndexerGovernorType =
  | "CONSTITUTIONAL"
  | "NON_CONSTITUTIONAL"
  | "L1_VOTING";

/**
 * How far an executed proposal's timelock operations have got, as the indexer
 * derives it. The L1 voting governor only reaches the `L1_*`, `L2_RETRYABLE_*`
 * and `FULLY_EXECUTED` values.
 */
export type IndexerExecutionPhase =
  | "L2_TIMELOCK_PENDING"
  | "L2_TIMELOCK_EXECUTED"
  | "L1_CHALLENGE_PERIOD"
  | "L1_TIMELOCK_PENDING"
  | "L1_TIMELOCK_EXECUTED"
  | "L2_RETRYABLE_PENDING"
  | "FULLY_EXECUTED";

export type TallyProposalIndexEntry = {
  proposalId: string;
  governorAddress: string;
  /**
   * The remaining fields up to `executionCancelled` are optional because an
   * older indexer deployment does not serve them; an entry without them is an
   * Arbitrum One proposal.
   */
  governorType?: IndexerGovernorType | null;
  /** 42161 for the Arbitrum One governors; 1 (or local 1337) for L1 voting */
  chainId?: number | null;
  /**
   * L1 voting only (null elsewhere): votes wait for the snapshot lock, and
   * `snapshotBlock` is the locked block once this is true.
   */
  snapshotLocked?: boolean | null;
  executionPhase?: IndexerExecutionPhase | null;
  /** A timelock operation was cancelled: `executionPhase` is where it stopped */
  executionCancelled?: boolean;
  /** The governor's quorum at the snapshot, null until the indexer reads it */
  quorum?: string | null;
  snapshotBlock: number;
  state: string | null;
  proposer: string | null;
  description: string | null;
  /**
   * Transaction that emitted `ProposalCreated`, which is the only handle the
   * lifecycle tracker has on a proposal. Optional because an older indexer
   * deployment may not serve it; without it the table falls back to finding the
   * hash by scanning `ProposalCreated` logs over the recent window.
   */
  creationTxHash?: string | null;
  /** L2 block of the `ProposalCreated` event. Optional for older deployments. */
  createdAtBlock?: number | null;
  /**
   * Unix seconds of the `ProposalCreated` block. The indexer serializes it as
   * a string because it is a bigint upstream. Optional for older deployments.
   */
  createdAtTimestamp?: string | null;
};

export type TallyAddressDisplayRecord = {
  address: string;
  label: string | null;
  title: string | null;
  picture: string | null;
  profileUrl: string | null;
  source: "candidate" | "delegate" | "address";
};

/** Someone delegating to a delegate now. `balance` is their live ARB (wei), null if unread. */
export type TallyDelegator = {
  address: string;
  balance: string | null;
  delegatedAtBlock: string;
  delegatedAtTimestamp: string;
  txHash: string;
  display: TallyAddressDisplayRecord;
};

export type TallyDelegatorsPage = {
  totalCount: number;
  /** The block every balance was read at; null when the chain couldn't be read. */
  balancesAsOfBlock: string | null;
  delegators: TallyDelegator[];
};

/** Someone who delegated here and moved away. `amountRemoved` is the ARB (wei) they took. */
export type TallyFormerDelegator = {
  address: string;
  amountRemoved: string;
  leftAtBlock: string;
  leftAtTimestamp: string;
  leftTxHash: string;
  /** The zero address when they undelegated. */
  nowDelegatesTo: string;
  display: TallyAddressDisplayRecord;
  nowDelegatesToDisplay: TallyAddressDisplayRecord;
};

export type TallyFormerDelegatorsPage = {
  totalCount: number;
  delegators: TallyFormerDelegator[];
};

export type TallyDataStats = {
  delegates: number;
  delegateIndex: number;
  delegateLabels: number;
  delegateSearch: number;
  electionCandidates: number;
  httpvfs: null;
};

export interface TallyDataClient {
  getDelegateList(
    minVotingPower?: string,
    limit?: number
  ): Promise<TallyDelegateListResult>;
  getDelegatesPage(
    params: DelegatePageParams
  ): Promise<TallyDelegateListResult>;
  getDelegateCount(
    params?: DelegateCountParams
  ): Promise<TallyDelegateCountResult>;
  getDelegate(address: string): Promise<TallyDelegateProfile | null>;
  getDelegateSummaries(
    addresses: string[]
  ): Promise<Map<string, TallyDelegateSummary>>;
  searchDelegates(
    query: string,
    limit?: number
  ): Promise<TallyDelegateSearchResult[]>;
  getCandidate(address: string): Promise<TallyElectionCandidate | null>;
  getCandidateSummaries(
    addresses: string[]
  ): Promise<Map<string, TallyCandidateSummary>>;
  getAddressDisplayRecords(
    addresses: string[]
  ): Promise<Map<string, TallyAddressDisplayRecord>>;
  getDelegateVotes(address: string): Promise<TallyDelegateVote[]>;
  getDelegatorsPage(
    address: string,
    offset: number,
    limit: number
  ): Promise<TallyDelegatorsPage>;
  getFormerDelegatorsPage(
    address: string,
    offset: number,
    limit: number
  ): Promise<TallyFormerDelegatorsPage>;
  getProposalVotes(
    proposalId: string,
    governorAddress: string
  ): Promise<TallyProposalVoter[]>;
  getProposalVoteSummary(
    proposalId: string,
    governorAddress: string
  ): Promise<TallyProposalVoteSummary>;
  getAllProposalVoteSummaries(): Promise<TallyProposalVoteSummaryEntry[]>;
  getProposalVotersPage(
    proposalId: string,
    governorAddress: string,
    support: TallyProposalVoteSupport,
    offset: number,
    limit: number
  ): Promise<TallyProposalVoter[]>;
  getProposalsIndex(): Promise<TallyProposalIndexEntry[]>;
  getProposalIndexEntry(
    proposalId: string,
    governorAddress: string
  ): Promise<TallyProposalIndexEntry | null>;
  getDelegateVotesWatermarkBlock(): Promise<number>;
  getStats(): Promise<TallyDataStats>;
}
