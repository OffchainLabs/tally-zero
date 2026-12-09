import { getIndexerUrl } from "@/lib/indexer/server";
import { reconcileAvatars } from "@/lib/storage/reconcile-avatars";

async function main() {
  const args = process.argv.slice(2);
  const apply = args.length === 1 && args[0] === "--apply";
  if (args.length > 0 && !apply) throw new Error("Expected only --apply.");

  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token || !getIndexerUrl()) {
    throw new Error("Set BLOB_READ_WRITE_TOKEN and GOVERNANCE_INDEXER_URL.");
  }

  const counts = await reconcileAvatars(token, apply);
  console.log(JSON.stringify({ mode: apply ? "apply" : "preview", ...counts }));
  if (counts.unverified > 0) process.exitCode = 1;
}

void main().catch(() => {
  console.error("Avatar reconciliation stopped before completing.");
  process.exitCode = 1;
});
