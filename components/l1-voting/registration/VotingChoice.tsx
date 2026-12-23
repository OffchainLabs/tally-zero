"use client";

import { Check, ExternalLink } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import type { Address } from "viem";

import {
  type Chain,
  ChainLogo,
  chainName,
} from "@/components/l1-voting/ChainLogo";
import { addressExplorerHref } from "@/components/l1-voting/registration/AddressName";
import { cn } from "@/lib/utils";

/** A labelled row of the choice card: the label on the left, its value or choices beside it. */
export function ChoiceRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <>
      <dt className="pt-0.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

/** The list's own radios, in order (not controls inside a choice's input). */
const radiosOf = (group: HTMLElement) =>
  [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')].filter(
    (r) => r.closest('[role="radiogroup"]') === group
  );

const ARROW_STEP: Record<string, number> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};

/** Choices as one list with dividers: one border, no box per choice. */
export function ChoiceList({
  label,
  testId,
  value,
  children,
}: {
  label: string;
  testId: string;
  /** The chosen address, for tests and the e2e page object. */
  value: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // One tab stop for the list, like native radios: the chosen row, else the first.
  useEffect(() => {
    const radios = radiosOf(ref.current!);
    const stop =
      radios.find((r) => r.getAttribute("aria-checked") === "true") ??
      radios.find((r) => !r.disabled);
    for (const r of radios) r.tabIndex = r === stop ? 0 : -1;
  });
  // Arrow keys move to the next or previous row and pick it.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // With a modifier the arrows belong to the browser (Back and Forward).
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const step = ARROW_STEP[e.key];
    const radios = radiosOf(e.currentTarget).filter((r) => !r.disabled);
    const at = radios.indexOf(e.target as HTMLButtonElement);
    if (!step || at < 0) return;
    e.preventDefault();
    const next = radios[(at + step + radios.length) % radios.length]!;
    // Picking "Another … address" mounts its input, which takes the focus. Commit the pick now and
    // focus the row after it, so the arrows keep moving through the list; a click or Enter on the
    // row still leaves the focus in the input.
    if (next !== e.target) flushSync(() => next.click());
    next.focus();
  };
  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-label={label}
      data-testid={testId}
      data-value={value}
      onKeyDown={onKeyDown}
      className="divide-y divide-border/60 rounded-md border border-border/60"
    >
      {children}
    </div>
  );
}

export function Choice({
  selected,
  onSelect,
  chain,
  label,
  amount,
  tags = [],
  sub,
  warn,
  disabled,
  explorer,
  children,
  ...data
}: {
  selected: boolean;
  onSelect: () => void;
  chain: Chain;
  label: ReactNode;
  amount?: string;
  tags?: { text: string; strong?: boolean }[];
  sub?: ReactNode;
  warn?: boolean;
  disabled?: boolean;
  /**
   * The address to link to on its explorer. The link sits beside the radio, not inside it, so
   * following it doesn't pick the row.
   */
  explorer?: { address: Address; on: "ethereum" | "arbitrum" };
  /** Shown under the choice: an input, or what the choice adds. */
  children?: ReactNode;
  "data-testid"?: string;
  "data-arbitrum"?: string;
  "data-ethereum"?: string;
}) {
  return (
    <div className={cn("px-3 py-2.5", selected && "bg-primary/5")}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          role="radio"
          aria-checked={selected}
          disabled={disabled}
          onClick={onSelect}
          className="flex min-w-0 flex-1 items-center gap-3 rounded text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
          {...data}
        >
          <span
            aria-hidden
            className={cn(
              "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
              selected ? "border-primary" : "border-muted-foreground/50"
            )}
          >
            {selected && <span className="h-2 w-2 rounded-full bg-primary" />}
          </span>
          <ChainLogo chain={chain} />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2 text-sm">
              {label}
              {tags.map((t) => (
                <Tag key={t.text} strong={t.strong}>
                  {t.text}
                </Tag>
              ))}
            </span>
            {sub && (
              <span
                className={cn(
                  "block text-xs",
                  warn
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-muted-foreground"
                )}
              >
                {sub}
              </span>
            )}
          </span>
          {amount && (
            <span className="shrink-0 text-sm font-semibold">{amount}</span>
          )}
        </button>
        {explorer && (
          <a
            href={addressExplorerHref(explorer.address, explorer.on)}
            target="_blank"
            rel="noopener noreferrer"
            title={explorer.address}
            aria-label={`View ${explorer.address} on ${explorer.on === "ethereum" ? "Etherscan" : "Arbiscan"}`}
            className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </a>
        )}
      </div>
      {children && <div className="pl-[3.25rem]">{children}</div>}
    </div>
  );
}

export function Tag({
  children,
  strong,
}: {
  children: ReactNode;
  strong?: boolean;
}) {
  return (
    <span
      className={cn(
        "rounded-full border px-1.5 py-px text-[10px] font-medium uppercase tracking-wide",
        strong
          ? "border-primary/40 bg-primary/10 text-primary"
          : "border-border bg-muted text-muted-foreground"
      )}
    >
      {children}
    </span>
  );
}

/** What someone votes with on one chain after the choice. */
export function Tile({
  chain,
  who,
  value,
  testId,
}: {
  chain: Chain;
  who: ReactNode;
  value: string;
  testId: string;
}) {
  return (
    <div
      className="flex items-center gap-2.5 rounded-md bg-muted/40 px-3 py-2"
      data-testid={testId}
    >
      <ChainLogo chain={chain} size={20} />
      <div className="min-w-0">
        <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
          {chainName(chain)} · {who}
        </p>
        <p className="text-sm font-semibold">{value}</p>
      </div>
    </div>
  );
}

export type Part = "yours" | "theirs" | "unused";

/**
 * The reference data-viz palette's categorical slots 1 and 2 (blue, orange), validated for CVD
 * separation on light and dark surfaces. "Not used on Ethereum" is a hatched neutral, so it never
 * reads as a third series. Every bar has its figures in the text beside it.
 */
const PART_CLASS: Record<Part, string> = {
  yours: "bg-[#257de0] dark:bg-[#338ced]",
  theirs: "bg-[#f47230] dark:bg-[#e76624]",
  unused:
    "bg-muted-foreground/25 bg-[repeating-linear-gradient(135deg,transparent_0_3px,rgba(127,127,127,0.35)_3px_5px)]",
};

/**
 * One continuous bar: whose voting power the choice uses on Ethereum, and what it leaves unused.
 * Each part's name and amount are in its tooltip and the bar's accessible name; the legend names
 * the parts drawn.
 */
export function PowerBar({
  parts,
}: {
  parts: { part: Part; value: bigint; label: string; amount: string }[];
}) {
  const shown = parts.filter((p) => p.value > BigInt(0));
  const total = shown.reduce((sum, p) => sum + p.value, BigInt(0));
  if (total === BigInt(0)) return null;
  const pct = (v: bigint) => Number((v * BigInt(10000)) / total) / 100;
  return (
    <div className="space-y-1.5">
      <div
        role="img"
        aria-label={shown.map((p) => `${p.label}: ${p.amount}`).join("; ")}
        data-testid="l1-reg-power-bar"
        className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
      >
        {shown.map((p) => (
          <span
            key={p.label}
            data-part={p.part}
            title={`${p.label}: ${p.amount}`}
            style={{ width: `${pct(p.value)}%` }}
            className={cn("h-full min-w-1", PART_CLASS[p.part])}
          />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        {shown.map((p) => (
          <li
            key={p.part}
            data-part={p.part}
            className="flex items-center gap-1.5 [overflow-wrap:anywhere]"
          >
            <span
              aria-hidden
              className={cn(
                "h-2 w-3 shrink-0 rounded-full",
                PART_CLASS[p.part]
              )}
            />
            {p.part === "unused" ? "Not used on Ethereum" : p.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

export type RowState = "done" | "now" | "later";

/** One transaction in the To do list: its chain, what it does, and (until done) how to do it. */
export function ToDoRow({
  n,
  chain,
  state,
  title,
  hint,
  testId,
  children,
}: {
  n: number;
  chain: Chain;
  state: RowState;
  title: ReactNode;
  hint?: ReactNode;
  testId: string;
  children?: ReactNode;
}) {
  const done = state === "done";
  return (
    <li
      data-testid={testId}
      data-state={state}
      className="space-y-2 py-3 first:pt-0 last:pb-0"
    >
      <div className="flex items-start gap-3">
        <span
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-medium",
            done
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              : state === "now"
                ? "bg-primary/15 text-primary"
                : "bg-muted text-muted-foreground"
          )}
          aria-label={done ? "Done" : undefined}
        >
          {done ? <Check className="h-3.5 w-3.5" /> : n}
        </span>
        <span className="flex h-6 items-center">
          <ChainLogo chain={chain} />
        </span>
        <p
          className={cn(
            "min-w-0 flex-1 pt-0.5 text-sm",
            (done || state === "later") && "text-muted-foreground"
          )}
        >
          {title}
          {hint && !done && <span className="mt-1 block w-fit">{hint}</span>}
        </p>
        {done && (
          <span className="pt-1 text-xs text-muted-foreground">Done</span>
        )}
      </div>
      {children && <div className="space-y-2 pl-[3.75rem]">{children}</div>}
    </li>
  );
}
