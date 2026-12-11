// Profile contract consumed by this UI, mirroring the indexer's SIWE types
// (packages/indexer/src/siwe/types.ts) wherever this UI reads them. The session
// response below carried only `address` and `profile` until acting-as-a-Safe
// gave the subject fields a caller.
export type ProfileFields = {
  name: string | null;
  bio: string | null;
  picture: string | null;
  twitter: string | null;
  discourseUsername: string | null;
  discourseProfileLink: string | null;
  statement: string | null;
  isSeekingDelegation: boolean | null;
  issues: string[] | null;
};

export type ProfileSource = "owned" | "seed" | "ens" | null;

export type ResolvedProfile = ProfileFields & {
  sources: Record<keyof ProfileFields, ProfileSource>;
};

export type ProfilePatch = Partial<ProfileFields> & {
  clearFields?: (keyof ProfileFields)[];
};

export type PendingAvatarCleanup = { id: string; picture: string };

// GET /api/me. `safes` is a bare address list here; the enriched form (owners,
// threshold) only comes from GET /api/auth/safes — don't conflate the two.
// `actingAs` and `effectiveAddress` are absent from indexers without act-as;
// read the subject through sessionSubject().
export type MeResponse = {
  address: string;
  actingAs?: string | null;
  effectiveAddress?: string;
  profile: ResolvedProfile;
  ownedFields: string[];
  pendingAvatarCleanup?: PendingAvatarCleanup[];
  privacyControlsAvailable?: true;
  safes: string[];
};

// PATCH /api/me/profile, and GET /api/me/profile (same shape).
export type ProfilePatchResult = {
  owned: Partial<ProfileFields>;
  resolved: ResolvedProfile;
};

// GET /api/auth/safes. Every entry is re-read on chain, so a Safe that stops
// answering getOwners() silently drops out of the list.
export type KnownSafe = {
  address: string;
  name: string | null;
  owners: string[];
  threshold: number;
};

// POST/DELETE /api/auth/act-as. `actingAs` is null after DELETE.
export type ActAsResponse = {
  address: string;
  actingAs: string | null;
};

// Named for the draft API, not just `GovernorType`, because config/governors.ts
// already owns that name with different values ("core" | "treasury"). The
// drafts UI has to map between the two, so both end up imported side by side.
export type DraftGovernorType = "CONSTITUTIONAL" | "TREASURY";

export type DraftStatus = "draft" | "published" | "submitted";

export type DraftAction = {
  target: string;
  /** Decimal wei string, not hex. */
  value: string;
  calldata: string;
  signature?: string;
};

export type DraftFields = {
  title: string;
  description: string;
  governorType: DraftGovernorType;
  actions: DraftAction[];
};

export type DraftOnchain = {
  transactionHash: string;
  governorAddress: string;
  proposalId: string;
  submittedBy: string;
  submittedAt: string;
};

export type Draft = DraftFields & {
  id: string;
  author: string;
  status: DraftStatus;
  /** Set on publish; the unguessable slug is the capability to read it. */
  shareSlug: string | null;
  onchain: DraftOnchain | null;
  createdAt: string;
  updatedAt: string;
};

// GET /api/me/drafts — list view omits description, actions, author, onchain.
export type DraftSummary = {
  id: string;
  title: string;
  governorType: DraftGovernorType;
  status: DraftStatus;
  shareSlug: string | null;
  createdAt: string;
  updatedAt: string;
};

// POST /api/drafts/shared/:slug/submitted
export type DraftSubmission = {
  transactionHash: string;
  governorAddress: string;
  proposalId: string;
};

export type ElectionStatus = "upcoming" | "nominee" | "member" | "complete";

// On the governors' L1-block clock, computed by the indexer.
export type ElectionPhase =
  | "CONTENDER_SUBMISSION"
  | "NOMINEE_SELECTION"
  | "COMPLIANCE_CHECK"
  | "MEMBER_ELECTION"
  | "PENDING_EXECUTION"
  | "COMPLETED";

// `id` is `${governorAddress}:${proposalId}` — encode it before use in a path.
export type ElectionSummary = {
  id: string;
  /** The governor's election number, 0-based; null if the indexer could not read it. */
  electionIndex: number | null;
  /** Null when the indexer could not read the election number. */
  cohort: 0 | 1 | null;
  status: ElectionStatus;
  phase: ElectionPhase;
  /** Contenders can register, so new candidate profiles are accepted. */
  contenderSubmissionOpen: boolean;
  /** Estimated close of that window (ISO-8601). */
  contenderSubmissionEndsAt: string | null;
  startedAt: string;
  closedAt: string | null;
};

// GET /api/elections/current
export type CurrentElection = {
  /** The latest election unless it has completed. */
  election: ElectionSummary | null;
  contenderSubmissionOpen: boolean;
  /** When the next election can start (ISO-8601). */
  nextElectionAt: string | null;
};

export type CandidateProfileFields = {
  name: string;
  title: string | null;
  twitter: string | null;
  type: string | null;
  representative: string | null;
  motivation: string | null;
  experience: string | null;
  skills: string[] | null;
  projects: string | null;
  country: string | null;
};

export type CandidateProfileVersion = CandidateProfileFields & {
  address: string;
  electionId: string;
  version: number;
  createdAt: string;
};

// GET /api/me/candidate-profile/:electionId. Versions are append-only, so
// `versions` is history metadata only — the field payload lives on `current`.
export type MyCandidateProfile = {
  canRemove?: boolean;
  current: CandidateProfileVersion | null;
  versions: { version: number; createdAt: string }[];
  /** The server's verdict on a save, by the same rule the PUT enforces. */
  canWrite: boolean;
  writeBlockedReason: CandidateWriteBlock | null;
};

export type CandidateWriteBlock =
  | "election_complete"
  | "not_current_election"
  | "not_candidate"
  | "contender_submission_closed";
