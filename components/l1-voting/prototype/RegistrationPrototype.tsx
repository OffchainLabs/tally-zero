"use client";

/**
 * A static prototype of the "Your Voting Power on Ethereum" registration page, kept for design
 * review and future iterations of the UX (plan-l1-registration-ux-rethink.md). It uses fixed
 * numbers from the local testnode, reads no chain, and its buttons do nothing. Switchers at the top
 * pick the state: who named whom, and where the wallet's voting power comes from.
 *
 * It shares no components with the real page (`L1Registration`) on purpose, so either can change
 * without breaking the other. Served at /dev/l1-registration-prototype outside production.
 */

import { AlertTriangle, Check, ChevronRight, Info } from "lucide-react";
import { type ReactNode, useState } from "react";

import { type Chain, ChainLogo } from "@/components/l1-voting/ChainLogo";
import { Button } from "@/components/ui/Button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";

type Scenario = "named" | "paired" | "broken" | "owner";
const SCENARIOS: { key: Scenario; label: string }[] = [
  { key: "named", label: "A Safe named this wallet" },
  { key: "paired", label: "Already paired with the Safe" },
  { key: "broken", label: "Names an address that doesn't name it back" },
  { key: "owner", label: "Owns a Safe that names nobody" },
];

const WALLET = "0x90F7…b906";
const SAFE = "0x8Df5…5c9B";
const OTHER = "0x12ab…34cd";
const COSIGNER = "0x3C44…93BC";
/** The wallet's voting power, all of it ARB it holds and delegates to itself. */
const OWN = 100;
/** Where the wallet's 100M of voting power comes from: ARB it holds, or others' delegations. */
type Holding = "held" | "delegated" | "mixed";
const HOLDINGS: { key: Holding; label: string; held: number }[] = [
  { key: "held", label: "Holds 100M ARB", held: 100 },
  { key: "delegated", label: "All 100M delegated to it by others", held: 0 },
  { key: "mixed", label: "Holds 80M, 20M delegated by others", held: 80 },
];
const SAFE_VOTES = 5;
const OTHER_VOTES = 7;
/** The Safe's signers when the wallet is one of them: the wallet and COSIGNER, both needed. */
const SAFE_SIGNERS = 2;
const SIGNERS_TAG = `You are 1 of ${SAFE_SIGNERS} signers`;

const arb = (m: number | undefined) =>
  m === undefined ? "…" : m === 0 ? "0 ARB" : `${m}M ARB`;

type Source = "own" | "safe" | "other" | "another";
type Voter = "none" | "wallet" | "another";
type Part = "yours" | "theirs" | "unused";

const PART_CLASS: Record<Part, string> = {
  yours: "bg-[#257de0] dark:bg-[#338ced]",
  theirs: "bg-[#f47230] dark:bg-[#e76624]",
  unused:
    "bg-muted-foreground/25 bg-[repeating-linear-gradient(135deg,transparent_0_3px,rgba(127,127,127,0.35)_3px_5px)]",
};

type Row = {
  key: string;
  chain: Chain;
  text: ReactNode;
  done?: boolean;
  optional?: boolean;
  action?: string;
  safe?: boolean;
  call: ReactNode;
};

export function RegistrationPrototype() {
  const [scenario, setScenario] = useState<Scenario>("named");
  const todaySource: Source =
    scenario === "paired" ? "safe" : scenario === "broken" ? "other" : "own";
  // Opens on today's source: nothing changes until the user picks.
  const [source, setSource] = useState<Source>(todaySource);
  // The address the "Also delegate" tick was given for; it counts only while that is still the typed one.
  const [combineFor, setCombineFor] = useState("");
  const [holding, setHolding] = useState<Holding>("held");
  const held = HOLDINGS.find((h) => h.key === holding)!.held;
  const fromOthers = OWN - held;
  const [subject, setSubject] = useState<"wallet" | "safe">("wallet");
  const [voter, setVoter] = useState<Voter>("none");
  const [typed, setTyped] = useState("");
  // "Find my Safes" clicked: only then does the page know which Safes list this wallet as a signer.
  const [safesFound, setSafesFound] = useState(false);

  const pickScenario = (next: Scenario) => {
    setScenario(next);
    setSource(next === "paired" ? "safe" : next === "broken" ? "other" : "own");
    setCombineFor("");
    setSubject("wallet");
    setVoter("none");
    setTyped("");
    setSafesFound(false);
  };
  const pickSource = (next: Source) => {
    setSource(next);
    setCombineFor("");
  };

  const ownsSafe = scenario === "owner" && safesFound;
  // A tick counts only while its offer shows: under a typed address, with ARB to move.
  const delegating =
    combineFor !== "" &&
    combineFor === typed &&
    source === "another" &&
    held > 0;
  const forSafe = ownsSafe && subject === "safe";
  const safeNamesWallet = scenario !== "owner";
  const walletNamesSafe = scenario === "paired";

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 py-6">
      <div className="space-y-2 rounded-md border border-dashed border-amber-500/50 p-3 text-xs">
        <p className="font-medium text-amber-600 dark:text-amber-400">
          Prototype: static numbers from the local testnode, not wired to the
          chains. Pick a state:
        </p>
        <div className="flex flex-wrap gap-2">
          {SCENARIOS.map((s) => (
            <Button
              key={s.key}
              size="sm"
              variant={scenario === s.key ? "default" : "outline"}
              onClick={() => pickScenario(s.key)}
            >
              {s.label}
            </Button>
          ))}
        </div>
        <p className="pt-1 font-medium text-amber-600 dark:text-amber-400">
          The connected wallet&apos;s 100M of voting power:
        </p>
        <div className="flex flex-wrap gap-2">
          {HOLDINGS.map((h) => (
            <Button
              key={h.key}
              size="sm"
              variant={holding === h.key ? "default" : "outline"}
              onClick={() => {
                setHolding(h.key);
                setCombineFor("");
              }}
            >
              {h.label}
            </Button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h1 className="text-3xl font-bold tracking-tight">
          Your Voting Power on Ethereum
        </h1>
        <p className="text-muted-foreground">
          Most proposals are voted on Arbitrum One and don&apos;t need this. For
          proposals voted on Ethereum, choose whose Arbitrum One voting power
          your Ethereum wallet votes with.
        </p>
      </div>

      <Card variant="glass">
        <CardContent className="space-y-5 pt-6">
          {ownsSafe && (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-muted-foreground">Set up voting for</span>
              <div className="inline-flex rounded-md border border-border p-0.5">
                {(
                  [
                    ["wallet", <>This wallet</>],
                    ["safe", <>Safe {SAFE}</>],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setSubject(key);
                      setVoter("none");
                      pickSource("own");
                      setTyped("");
                    }}
                    className={`rounded px-3 py-1 text-sm ${
                      subject === key
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {safesFound ? (
            !ownsSafe && (
              <p className="text-sm text-muted-foreground">
                Found no Safes that list this wallet as a signer.
              </p>
            )
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setSafesFound(true)}
              >
                Find my Safes
              </Button>
              <span className="text-xs text-muted-foreground">
                Looks for Safes that list this wallet as a signer. This sends
                this wallet&apos;s address to the Safe Transaction Service.
              </span>
            </div>
          )}

          <Today scenario={scenario} forSafe={forSafe} />

          <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-[9rem_minmax(0,1fr)]">
            {forSafe ? (
              <>
                <Label>Voting power from</Label>
                <dd className="flex flex-wrap items-center gap-2 text-sm">
                  <ChainLogo chain="arbitrum" />
                  <span className="font-medium">Safe {SAFE}</span>
                  <Tag>{SIGNERS_TAG}</Tag>
                  <span className="ml-auto font-semibold">
                    {arb(SAFE_VOTES)}
                  </span>
                </dd>
                <Label>Voting wallet</Label>
                <dd>
                  <ChoiceList>
                    <Choice
                      selected={voter === "none"}
                      onSelect={() => setVoter("none")}
                      chain="ethereum"
                      label="None yet"
                      tag="Current"
                      sub="The Safe's voting power isn't used on Ethereum."
                    />
                    <Choice
                      selected={voter === "wallet"}
                      onSelect={() => setVoter("wallet")}
                      chain="ethereum"
                      label={
                        <>
                          <ConnectedPill /> {WALLET}
                        </>
                      }
                    />
                    <Choice
                      selected={voter === "another"}
                      onSelect={() => setVoter("another")}
                      chain="ethereum"
                      label="Another Ethereum address…"
                    >
                      {voter === "another" && (
                        <Input
                          placeholder="0x…"
                          value={typed}
                          onChange={(e) => setTyped(e.target.value)}
                          className="mt-2 font-mono"
                        />
                      )}
                    </Choice>
                  </ChoiceList>
                </dd>
              </>
            ) : (
              <>
                <Label>Voting wallet</Label>
                <dd className="flex flex-wrap items-center gap-2 text-sm">
                  <ChainLogo chain="ethereum" />
                  <ConnectedPill />
                  <span className="font-mono text-xs text-muted-foreground">
                    {WALLET}
                  </span>
                  <button
                    type="button"
                    className="ml-auto text-xs text-muted-foreground underline"
                  >
                    Change
                  </button>
                </dd>
                <Label>Voting power from</Label>
                <dd>
                  <ChoiceList>
                    <Choice
                      selected={source === "own"}
                      onSelect={() => pickSource("own")}
                      chain="arbitrum"
                      label="Your own voting power"
                      amount={arb(OWN)}
                      tag={todaySource === "own" ? "Current" : undefined}
                      sub={
                        fromOthers === 0
                          ? "All of it ARB you hold, delegated to yourself"
                          : held === 0
                            ? "All of it delegated to you by other holders"
                            : `${arb(held)} you hold + ${arb(fromOthers)} delegated to you by others`
                      }
                    />
                    {(scenario !== "owner" || ownsSafe) && (
                      <Choice
                        selected={source === "safe"}
                        onSelect={() => pickSource("safe")}
                        chain="arbitrum"
                        label={<>Safe {SAFE}</>}
                        amount={arb(SAFE_VOTES)}
                        tag={todaySource === "safe" ? "Current" : undefined}
                        tag2={ownsSafe ? SIGNERS_TAG : "Named this wallet"}
                        sub={
                          ownsSafe
                            ? "Its signers name this wallet on Arbitrum One first."
                            : undefined
                        }
                      >
                        {/* A found or named Safe isn't clearly this wallet's to vote with: the
                          wallet isn't a signer, or the Safe needs another signature. So no
                          offer to delegate to it, only how to get one. */}
                        {source === "safe" &&
                          (held > 0 ? (
                            <p className="mt-3 flex gap-2 text-xs text-muted-foreground">
                              <Info
                                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                aria-hidden
                              />
                              <span>
                                {ownsSafe
                                  ? "This Safe has other signers."
                                  : "This wallet is not a signer of this Safe."}{" "}
                                To also delegate the ARB you hold to it, enter
                                its address under &quot;Another Arbitrum One
                                address…&quot;.
                              </span>
                            </p>
                          ) : (
                            <p className="mt-3 flex gap-2 text-xs text-muted-foreground">
                              <Info
                                className="mt-0.5 h-3.5 w-3.5 shrink-0"
                                aria-hidden
                              />
                              <span>
                                You can&apos;t add your voting power to the
                                Safe&apos;s: all {arb(OWN)} of it was delegated
                                to you by other holders, and only they can move
                                it. On Ethereum you vote with one or the other.
                              </span>
                            </p>
                          ))}
                      </Choice>
                    )}
                    {scenario === "broken" && (
                      <Choice
                        selected={source === "other"}
                        onSelect={() => pickSource("other")}
                        chain="arbitrum"
                        label={OTHER}
                        amount={arb(OTHER_VOTES)}
                        tag="Current"
                        sub="Doesn't count: it doesn't name this wallet back."
                        warn
                      />
                    )}
                    <Choice
                      selected={source === "another"}
                      onSelect={() => pickSource("another")}
                      chain="arbitrum"
                      label="Another Arbitrum One address…"
                    >
                      {source === "another" && (
                        <Input
                          placeholder="0x…"
                          value={typed}
                          onChange={(e) => setTyped(e.target.value)}
                          className="mt-2 font-mono"
                        />
                      )}
                      {/* A typed address is one the user chose: the offer shows for it. */}
                      {source === "another" && typed !== "" && held > 0 && (
                        <label className="mt-3 flex cursor-pointer gap-2.5 text-sm">
                          <input
                            type="checkbox"
                            checked={combineFor === typed}
                            onChange={(e) =>
                              setCombineFor(e.target.checked ? typed : "")
                            }
                            className="mt-0.5 h-4 w-4 accent-[hsl(var(--primary))]"
                          />
                          <span>
                            Also delegate the {arb(held)} you hold to {typed}
                            <span className="block text-xs text-muted-foreground">
                              Then you vote on Ethereum with both. Delegation
                              isn&apos;t per chain: {typed} votes with it on
                              Arbitrum One too, and you don&apos;t.
                              {fromOthers > 0 && (
                                <>
                                  {" "}
                                  The {arb(fromOthers)} other holders delegated
                                  to you stays with you: only they can move it.
                                </>
                              )}
                            </span>
                          </span>
                        </label>
                      )}
                    </Choice>
                  </ChoiceList>
                </dd>
              </>
            )}

            <Label>After this</Label>
            <dd>
              <AfterThis
                forSafe={forSafe}
                voter={voter}
                source={source}
                delegating={delegating}
                held={held}
                safeKnown={scenario !== "owner" || ownsSafe}
              />
            </dd>
          </dl>
        </CardContent>
      </Card>

      <ToDo
        rows={rows({
          scenario,
          forSafe,
          voter,
          source,
          delegating,
          held,
          todaySource,
          safeNamesWallet,
          walletNamesSafe,
          typed,
        })}
        warning={
          !forSafe && scenario === "paired" && source !== "safe" ? (
            <>
              Counts for new proposals voted on Ethereum. Proposals already open
              keep the Safe&apos;s voting power.
            </>
          ) : undefined
        }
        nothing={nothingText({ forSafe, source })}
      />

      <details className="group text-sm">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight
            className="h-4 w-4 transition-transform group-open:rotate-90"
            aria-hidden
          />
          How this works
        </summary>
        <ul className="mt-2 list-disc space-y-1.5 pl-9 text-muted-foreground">
          <li>
            On Ethereum a wallet votes with one Arbitrum One address&apos;s
            voting power. Voting power is ARB delegated to that address, by its
            holder or by others.
          </li>
          <li>
            A proposal on Ethereum counts voting power at an Arbitrum One block
            from about 7 days before its snapshot, so a change counts after
            about 7 days. Proposals already open keep what they started with.
          </li>
          <li>
            Naming on Ethereum is optional: the vote panel does it on your first
            vote on Ethereum, as one more transaction.
          </li>
          <li>
            To undo a delegation, delegate back to yourself on Arbitrum One. To
            change what you vote with, pick another source here.
          </li>
        </ul>
      </details>
    </div>
  );
}

function Today({
  scenario,
  forSafe,
}: {
  scenario: Scenario;
  forSafe: boolean;
}) {
  const warn = scenario === "broken";
  return (
    <p
      className={`flex items-start gap-2 rounded-md px-3 py-2 text-sm ${
        warn ? "bg-amber-500/10" : "bg-muted/40"
      }`}
    >
      {warn ? (
        <AlertTriangle
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-500"
          aria-hidden
        />
      ) : (
        <ChainLogo chain="ethereum" />
      )}
      <span>
        <span className="mr-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Today
        </span>
        {forSafe ? (
          <>
            The Safe&apos;s voting power isn&apos;t used on Ethereum: it names
            no Ethereum wallet.
          </>
        ) : scenario === "paired" ? (
          <>
            This wallet votes on Ethereum with Safe {SAFE}&apos;s voting power:{" "}
            <b>{arb(SAFE_VOTES)}</b>
          </>
        ) : warn ? (
          <>
            This wallet names {OTHER} on Ethereum, but {OTHER} doesn&apos;t name
            it back on Arbitrum One. Its votes on Ethereum don&apos;t count on
            new proposals.
          </>
        ) : (
          <>
            This wallet votes on Ethereum with its own voting power:{" "}
            <b>{arb(OWN)}</b>
          </>
        )}
      </span>
    </p>
  );
}

function AfterThis({
  forSafe,
  voter,
  source,
  delegating,
  held,
  safeKnown,
}: {
  forSafe: boolean;
  voter: Voter;
  source: Source;
  delegating: boolean;
  held: number;
  safeKnown: boolean;
}) {
  if (forSafe) {
    return (
      <div className="space-y-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <Tile chain="arbitrum" who="The Safe votes with" value={SAFE_VOTES} />
          <Tile
            chain="ethereum"
            who={
              voter === "none"
                ? "Nobody votes with it"
                : voter === "wallet"
                  ? "This wallet votes with"
                  : "That address votes with"
            }
            value={voter === "none" ? undefined : SAFE_VOTES}
            empty={voter === "none" ? "Not used" : undefined}
          />
        </div>
        {voter === "wallet" && (
          <p className="flex gap-2 text-xs text-muted-foreground">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            This wallet&apos;s own {arb(OWN)} of voting power is then not used
            on Ethereum. To keep it, pick another Ethereum wallet for the Safe.
          </p>
        )}
      </div>
    );
  }
  const onEthereum =
    source === "own"
      ? OWN
      : source === "safe"
        ? SAFE_VOTES
        : source === "other"
          ? 0
          : undefined;
  const onArbitrum = delegating ? OWN - held : OWN;
  const parts: { part: Part; value: number; label: string }[] =
    source === "own"
      ? [
          { part: "yours", value: OWN, label: "Your voting power" },
          ...(safeKnown
            ? [
                {
                  part: "unused" as const,
                  value: SAFE_VOTES,
                  label: "Safe's, not used",
                },
              ]
            : []),
        ]
      : source === "safe"
        ? [
            {
              part: "unused",
              value: OWN,
              label: "Your voting power, not used",
            },
            { part: "theirs", value: SAFE_VOTES, label: "Safe's" },
          ]
        : [];
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  return (
    <div className="space-y-2.5">
      <div className="grid gap-2 sm:grid-cols-2">
        <Tile chain="arbitrum" who="You vote with" value={onArbitrum} />
        <Tile
          chain="ethereum"
          who="You vote with"
          value={onEthereum}
          empty={source === "other" ? "0 ARB, doesn't count" : undefined}
        />
      </div>
      {parts.length > 0 && (
        <div className="space-y-1.5">
          <div
            role="img"
            aria-label={parts
              .map((p) => `${p.label}: ${arb(p.value)}`)
              .join("; ")}
            className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
          >
            {parts.map((p) => (
              <span
                key={p.label}
                title={`${p.label}: ${arb(p.value)}`}
                style={{ width: `${(p.value / total) * 100}%` }}
                className={`h-full min-w-1 ${PART_CLASS[p.part]}`}
              />
            ))}
          </div>
          <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
            {(
              [
                ["yours", "Your voting power"],
                ["theirs", "Safe's voting power"],
                ["unused", "Not used on Ethereum"],
              ] as const
            )
              .filter(([part]) => safeKnown || part === "yours")
              .map(([part, label]) => (
                <li key={part} className="flex items-center gap-1.5">
                  <span
                    aria-hidden
                    className={`h-2 w-3 rounded-full ${PART_CLASS[part]}`}
                  />
                  {label}
                </li>
              ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function rows(s: {
  scenario: Scenario;
  forSafe: boolean;
  voter: Voter;
  source: Source;
  delegating: boolean;
  held: number;
  todaySource: Source;
  safeNamesWallet: boolean;
  walletNamesSafe: boolean;
  typed: string;
}): Row[] {
  const someone = s.typed || "that address";
  if (s.forSafe) {
    if (s.voter === "none") return [];
    const who = s.voter === "wallet" ? "this wallet" : someone;
    return [
      {
        key: "safe-names",
        chain: "arbitrum",
        text: <>The Safe names {who}</>,
        safe: true,
        call: (
          <>
            <Call>claim({s.voter === "wallet" ? WALLET : someone})</Call> on the
            delegate mapping on Arbitrum One, sent by the Safe
          </>
        ),
      },
      {
        key: "eth-names",
        chain: "ethereum",
        text: <>{s.voter === "wallet" ? "This wallet" : who} names the Safe</>,
        optional: true,
        action: s.voter === "wallet" ? "Name" : undefined,
        call: (
          <>
            <Call>claim({SAFE})</Call> on the delegate mapping on Ethereum
          </>
        ),
      },
    ];
  }
  if (s.source === "own")
    return s.todaySource === "own"
      ? []
      : [
          {
            key: "eth-names-self",
            chain: "ethereum",
            text: "This wallet names itself",
            action: "Name",
            call: (
              <>
                <Call>claim({WALLET})</Call> on the delegate mapping on Ethereum
              </>
            ),
          },
        ];
  if (s.source === "other") return [];
  if (s.source === "another")
    return [
      ...(s.delegating
        ? [
            {
              key: "delegate",
              chain: "arbitrum" as const,
              text: (
                <>
                  Delegate the {arb(s.held)} you hold to {someone}
                </>
              ),
              action: "Delegate",
              call: (
                <>
                  <Call>delegate({someone})</Call> on the ARB token on Arbitrum
                  One
                </>
              ),
            },
          ]
        : []),
      {
        key: "another-names",
        chain: "arbitrum",
        text: <>{someone} names this wallet</>,
        call: (
          <>
            <Call>claim({WALLET})</Call> on the delegate mapping on Arbitrum
            One, sent by {someone}
          </>
        ),
      },
      {
        key: "eth-names-another",
        chain: "ethereum",
        text: <>This wallet names {someone}</>,
        optional: true,
        action: "Name",
        call: (
          <>
            <Call>claim({someone})</Call> on the delegate mapping on Ethereum
          </>
        ),
      },
    ];
  const out: Row[] = [];
  out.push({
    key: "safe-names",
    chain: "arbitrum",
    text: "The Safe names this wallet",
    done: s.safeNamesWallet,
    safe: !s.safeNamesWallet,
    call: (
      <>
        <Call>claim({WALLET})</Call> on the delegate mapping on Arbitrum One,
        sent by the Safe
      </>
    ),
  });
  out.push({
    key: "eth-names",
    chain: "ethereum",
    text: "This wallet names the Safe",
    done: s.walletNamesSafe,
    optional: true,
    action: "Name",
    call: (
      <>
        <Call>claim({SAFE})</Call> on the delegate mapping on Ethereum
      </>
    ),
  });
  return out;
}

function nothingText(s: { forSafe: boolean; source: Source }): ReactNode {
  if (s.forSafe)
    return "Nothing to do. The Safe's voting power stays unused on Ethereum.";
  if (s.source === "other")
    return `Nothing to change. Votes from this wallet on Ethereum keep not counting until ${OTHER} names it on Arbitrum One.`;
  return "Nothing to do. This is what you vote with today.";
}

function ToDo({
  rows,
  warning,
  nothing,
}: {
  rows: Row[];
  warning?: ReactNode;
  nothing: ReactNode;
}) {
  const left = rows.filter((r) => !r.done).length;
  return (
    <Card variant="glass">
      <CardHeader className="flex-row items-baseline justify-between pb-2">
        <CardTitle className="text-base">To do</CardTitle>
        {rows.length > 0 && (
          <span className="text-xs text-muted-foreground">
            {left === 0 ? "All done" : `${left} left`}
          </span>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {left === 0 ? (
          <p className="flex gap-2 text-sm">
            <Check
              className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500"
              aria-hidden
            />
            {nothing}
          </p>
        ) : (
          <>
            {warning && (
              <p className="flex gap-2 text-xs text-amber-600 dark:text-amber-400">
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  aria-hidden
                />
                {warning}
              </p>
            )}
            <ol className="divide-y divide-border/60">
              {rows.map((r, i) => (
                <ToDoRow
                  key={r.key}
                  row={r}
                  n={rows.slice(0, i + 1).filter((x) => !x.done).length}
                />
              ))}
            </ol>
            <details className="group text-xs">
              <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                <ChevronRight
                  className="h-3.5 w-3.5 transition-transform group-open:rotate-90"
                  aria-hidden
                />
                Transaction details
              </summary>
              <ul className="mt-2 space-y-1 pl-5">
                {rows
                  .filter((r) => !r.done)
                  .map((r) => (
                    <li key={r.key}>{r.call}</li>
                  ))}
              </ul>
            </details>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ToDoRow({ row, n }: { row: Row; n: number }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-3">
        <span
          aria-hidden
          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-medium ${
            row.done
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              : "bg-primary/15 text-primary"
          }`}
        >
          {row.done ? <Check className="h-3.5 w-3.5" /> : n}
        </span>
        <ChainLogo chain={row.chain} />
        <span
          className={`min-w-0 flex-1 text-sm ${row.done ? "text-muted-foreground" : ""}`}
        >
          {row.text}
          {row.optional && !row.done && (
            <span
              className="ml-2 rounded-full border border-border px-1.5 py-px text-[10px] uppercase tracking-wide text-muted-foreground"
              title="The vote panel does this on your first vote on Ethereum, as one more transaction."
            >
              Optional
            </span>
          )}
        </span>
        {row.done ? (
          <span className="text-xs text-muted-foreground">Done</span>
        ) : row.safe ? (
          <Button size="sm" variant="outline" onClick={() => setOpen(!open)}>
            Signatures 1 of 2
            <ChevronRight
              className={`ml-1 h-3.5 w-3.5 transition-transform ${open ? "rotate-90" : ""}`}
              aria-hidden
            />
          </Button>
        ) : row.action ? (
          <span className="flex items-center gap-2">
            <span className="text-[11px] text-muted-foreground">
              {row.chain === "arbitrum" ? "Arbitrum One" : "Ethereum"}{" "}
              transaction
            </span>
            <Button size="sm">{row.action}</Button>
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">
            Sent by that address
          </span>
        )}
      </div>
      {row.safe && open && (
        <ul className="mt-3 space-y-1.5 pl-[4.25rem] text-xs">
          <li className="flex items-center gap-2">
            <Check className="h-3.5 w-3.5 text-emerald-500" aria-hidden />
            <span className="font-mono">{WALLET}</span> (you) signed
          </li>
          <li className="flex items-center gap-2 text-muted-foreground">
            <span className="h-3.5 w-3.5 rounded-full border border-muted-foreground/50" />
            <span className="font-mono">{COSIGNER}</span> hasn&apos;t signed
          </li>
          <li className="pt-1">
            <Button size="sm" disabled>
              Execute on Arbitrum One
            </Button>
          </li>
        </ul>
      )}
    </li>
  );
}

function Label({ children }: { children: ReactNode }) {
  return (
    <dt className="pt-0.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
      {children}
    </dt>
  );
}

function ChoiceList({ children }: { children: ReactNode }) {
  return (
    <div
      role="radiogroup"
      className="divide-y divide-border/60 rounded-md border border-border/60"
    >
      {children}
    </div>
  );
}

function Choice({
  selected,
  onSelect,
  chain,
  label,
  amount,
  tag,
  tag2,
  sub,
  warn,
  children,
}: {
  selected: boolean;
  onSelect: () => void;
  chain: Chain;
  label: ReactNode;
  amount?: string;
  tag?: string;
  tag2?: string;
  sub?: ReactNode;
  warn?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={`px-3 py-2.5 ${selected ? "bg-primary/5" : ""}`}>
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        onClick={onSelect}
        className="flex w-full items-center gap-3 text-left"
      >
        <span
          aria-hidden
          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
            selected ? "border-primary" : "border-muted-foreground/50"
          }`}
        >
          {selected && <span className="h-2 w-2 rounded-full bg-primary" />}
        </span>
        <ChainLogo chain={chain} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2 text-sm">
            {label}
            {tag && <Tag strong>{tag}</Tag>}
            {tag2 && <Tag>{tag2}</Tag>}
          </span>
          {sub && (
            <span
              className={`block text-xs ${warn ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}`}
            >
              {sub}
            </span>
          )}
        </span>
        {amount && (
          <span className="shrink-0 text-sm font-semibold">{amount}</span>
        )}
      </button>
      {children && <div className="pl-[3.25rem]">{children}</div>}
    </div>
  );
}

function Tag({ children, strong }: { children: ReactNode; strong?: boolean }) {
  return (
    <span
      className={`rounded-full border px-1.5 py-px text-[10px] font-medium uppercase tracking-wide ${
        strong
          ? "border-primary/40 bg-primary/10 text-primary"
          : "border-border bg-muted text-muted-foreground"
      }`}
    >
      {children}
    </span>
  );
}

function Tile({
  chain,
  who,
  value,
  empty,
}: {
  chain: Chain;
  who: string;
  value: number | undefined;
  empty?: string;
}) {
  return (
    <div className="flex items-center gap-2.5 rounded-md bg-muted/40 px-3 py-2">
      <ChainLogo chain={chain} size={20} />
      <div className="min-w-0">
        <p className="text-[11px] text-muted-foreground">
          {chain === "arbitrum" ? "Arbitrum One" : "Ethereum"} · {who}
        </p>
        <p className="text-sm font-semibold">{empty ?? arb(value)}</p>
      </div>
    </div>
  );
}

function ConnectedPill() {
  return (
    <span className="inline-flex items-center rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
      Connected wallet
    </span>
  );
}

function Call({ children }: { children: ReactNode }) {
  return (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
      {children}
    </code>
  );
}
