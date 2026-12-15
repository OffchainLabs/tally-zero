import { AlertTriangle, Check, ChevronRight } from "lucide-react";
import { type ReactNode } from "react";

import { type Chain, ChainLogo } from "@/components/l1-voting/ChainLogo";
import { Button } from "@/components/ui/Button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/Card";

export const WALLET = "0x90F7…b906";
export const SAFE = "0x8Df5…5c9B";
export const OTHER = "0x12ab…34cd";
export const arb = (m: number | undefined) =>
  m === undefined ? "…" : m === 0 ? "0 ARB" : `${m}M ARB`;

export type Source = "own" | "safe" | "other" | "another";
type Row = {
  key: string;
  chain: Chain;
  text: ReactNode;
  done?: boolean;
  optional?: boolean;
  action?: string;
  call: ReactNode;
};

export function rows(s: {
  source: Source;
  delegating: boolean;
  held: number;
  todaySource: Source;
  walletNamesSafe: boolean;
  typed: string;
}): Row[] {
  const someone = s.typed || "that address";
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
    done: true,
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

export function nothingText(source: Source): ReactNode {
  if (source === "other")
    return `Nothing to change. Votes from this wallet on Ethereum keep not counting until ${OTHER} names it on Arbitrum One.`;
  return "Nothing to do. This is what you vote with today.";
}

export function ToDo({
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
    </li>
  );
}

function Call({ children }: { children: ReactNode }) {
  return (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
      {children}
    </code>
  );
}
