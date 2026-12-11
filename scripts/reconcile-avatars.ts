import { getIndexerUrl } from "@/lib/indexer/server";
import {
  reconcileAvatars,
  reconcilePendingAvatars,
} from "@/lib/storage/reconcile-avatars";
import { readFile, writeFile } from "node:fs/promises";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ADDRESS = /^0x[a-f0-9]{40}$/;

async function main() {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token || !getIndexerUrl()) {
    throw new Error("Set BLOB_READ_WRITE_TOKEN and GOVERNANCE_INDEXER_URL.");
  }

  const args = process.argv.slice(2);
  if (args[0] === "--pending") {
    const [, input, flag, receipt] = args;
    if (
      !input ||
      !(
        args.length === 2 ||
        (args.length === 4 && flag === "--receipt" && receipt)
      )
    ) {
      throw new Error(
        "Expected --pending <private records> [--receipt <private receipt>]."
      );
    }
    const records = JSON.parse(await readFile(input, "utf8"));
    if (
      !Array.isArray(records) ||
      records.length > 100 ||
      records.some(
        (row) =>
          !row ||
          typeof row.id !== "string" ||
          !UUID.test(row.id) ||
          typeof row.address !== "string" ||
          !ADDRESS.test(row.address) ||
          typeof row.picture !== "string" ||
          row.picture.length > 2_000
      )
    ) {
      throw new Error("Invalid pending avatar records.");
    }
    const { ready, stale, unverified } = await reconcilePendingAvatars(
      token,
      records,
      Boolean(receipt)
    );
    if (receipt)
      await writeFile(receipt, JSON.stringify(ready) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    console.log(JSON.stringify({ stale, deleted: ready.length, unverified }));
    if (unverified > 0) process.exitCode = 1;
    return;
  }

  const apply = args.length === 1 && args[0] === "--apply";
  if (args.length > 0 && !apply) throw new Error("Expected only --apply.");
  const counts = await reconcileAvatars(token, apply);
  console.log(JSON.stringify({ mode: apply ? "apply" : "preview", ...counts }));
  if (counts.unverified > 0) process.exitCode = 1;
}

void main().catch(() => {
  console.error("Avatar reconciliation stopped before completing.");
  process.exitCode = 1;
});
