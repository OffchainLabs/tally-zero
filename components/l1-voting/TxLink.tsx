import { ExternalLink } from "lucide-react";
import type { Hex } from "viem";

import {
  explorerChainForChainId,
  getTxExplorerUrl,
} from "@/lib/explorer-utils";
import { shortenAddress } from "@/lib/format-utils";

/** A transaction's explorer link, or its short hash on a chain without an explorer. */
export function TxLink({ hash, chainId }: { hash: Hex; chainId: number }) {
  const chain = explorerChainForChainId(chainId);
  if (!chain)
    return (
      <span className="font-mono text-xs" title={hash}>
        {shortenAddress(hash.slice(0, 42))}
      </span>
    );
  return (
    <a
      href={getTxExplorerUrl(hash, chain)}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs underline"
    >
      View transaction <ExternalLink className="h-3 w-3" />
    </a>
  );
}
