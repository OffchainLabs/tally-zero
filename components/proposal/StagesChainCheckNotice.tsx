"use client";

import { Badge } from "@/components/ui/Badge";
import type { StagesChainCheck } from "@/hooks/use-stages-chain-check";
import { formatStageName } from "@/lib/lifecycle-utils";

const SOURCE_TEXT: Record<StagesChainCheck["source"], string> = {
  "l1-rpc": "the L1 governor and timelock, read over RPC",
  "gov-tracker": "gov-tracker's RPC trace",
};

/**
 * The result of checking the indexer's stages against the chain, above the
 * Lifecycle stages: an ERROR listing every disagreement, or one muted line.
 * Nothing for a proposal the check does not cover.
 */
export function StagesChainCheckNotice({ check }: { check: StagesChainCheck }) {
  if (check.status === "unsupported") return null;
  if (check.status === "mismatch") {
    return (
      <div
        role="alert"
        data-testid="stages-chain-check"
        data-status="mismatch"
        className="mb-4 rounded-lg border border-red-500/50 bg-red-500/10 p-3 text-sm"
      >
        <p className="font-semibold text-red-600 dark:text-red-400">
          ERROR: the indexer and the chain disagree
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          Compared with {SOURCE_TEXT[check.source]}. One of them is wrong. The
          stages below are the indexer&apos;s.
        </p>
        <ul className="mt-2 space-y-1 text-xs">
          {check.mismatches.map((mismatch) => (
            <li
              key={`${mismatch.stage}:${mismatch.field}`}
              className="[overflow-wrap:anywhere]"
            >
              <span className="font-medium">
                {formatStageName(mismatch.stage)}, {mismatch.field}:
              </span>{" "}
              indexer <span className="font-mono">{mismatch.indexer}</span>,
              chain <span className="font-mono">{mismatch.chain}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const text =
    check.status === "match"
      ? `Matches ${SOURCE_TEXT[check.source]}`
      : check.status === "checking"
        ? "Checking against the chain..."
        : "Couldn't check against the chain";

  return (
    <p
      data-testid="stages-chain-check"
      data-status={check.status}
      className="mb-3 text-xs text-muted-foreground"
    >
      {text}
    </p>
  );
}

/** The ERROR marker beside a proposal's state, shown only on a disagreement */
export function StagesChainCheckBadge({ check }: { check: StagesChainCheck }) {
  if (check.status !== "mismatch") return null;
  return (
    <Badge
      variant="destructive"
      data-testid="stages-chain-check-badge"
      className="text-xs font-semibold"
      title="The indexer's lifecycle disagrees with the chain. See the Lifecycle tab."
    >
      ERROR
    </Badge>
  );
}
