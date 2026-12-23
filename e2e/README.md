# SIWE browser tests

Use a disposable local stack. The suite writes profiles and drafts and creates a zero-value Treasury proposal on the local L2 (chain 412346). Submitted drafts remain in the test database. Every run uses a new draft title and proposal description.

1. In a sibling checkout of `arbitrum-governance-indexer` at `v0.0.23`, follow its local Postgres setup and run `pnpm start:local`. The default testnode image is `v0.2.0`.
2. Once election 0 appears at `http://localhost:42069/api/elections`, run the following from the frontend root. Repeat the seed after each fresh indexer boot. Replace the database URL if you set `LOCAL_DATABASE_URL` in the indexer.

```sh
psql postgres://postgres:postgres@localhost:5432/postgres -v schema=gov_local -f e2e/fixtures/late-nominee.sql
pnpm exec playwright install chromium
pnpm test:e2e
```

The draft fixture reads `../arbitrum-governance-indexer/.testnode/config/governance.json`. Set `GOVERNANCE_ADDRESSES_FILE` for a different checkout and `NEXT_PUBLIC_LOCAL_L2_RPC` for a different loopback port (default 8547). The browser maps Arbitrum One reads to the local token and governor. The author proposes on the testnode, a second account records the transaction, and the indexer checks the original receipt.

The baked election is already in voting. The SQL adds the candidate wallet as a late nominee, which can still write a profile. The blocked wallet has no candidate row. Only the empty-state test overrides the browser's election list. The manual **Full-stack SIWE e2e** workflow performs the seed automatically in its own database.
