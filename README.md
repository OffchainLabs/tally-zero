<p align="center">
	<h1 align="center"><b>TallyZero for ArbitrumDAO</b></h1>
<p align="center">
    Decentralized Governance Tracking for ArbitrumDAO
    <br />
    <br />
    <a href="https://github.com/withtally/tally-zero">Upstream</a>
    ·
    <a href="https://github.com/withtally/tally-zero/issues">Issues</a>
  </p>
</p>

# What is this

A fork of [TallyZero](https://github.com/withtally/tally-zero) purpose-built for **ArbitrumDAO** governance. It uses the [`@gzeoneth/gov-tracker`](https://github.com/gzeoneth/gov-tracker) SDK to track the full proposal lifecycle across L1 and L2, from voting through timelock execution and retryable ticket redemption.

## Key Features

- **Dual-governor support** — Core Governor (constitutional) and Treasury Governor (funding)
- **Full lifecycle tracking** — Tracks proposals through all stages: voting → L2 timelock → L1 challenge period → L1 timelock → retryable tickets → final execution
- **Security Council election support** — View and participate in Security Council member elections
- **RPC-direct governance data**. Proposals, delegates, lifecycle state, and Snapshot data are fetched directly from the blockchain or from CORS-enabled APIs. The only server-side code is a small first-party proxy used when importing a proposal description from the governance forum (which lacks CORS).
- **Bundled cache** — Ships with pre-built tracking checkpoints for instant resume without RPC calls
- **Delegate insights** — Pre-indexed delegate cache with voting power rankings

## Tech Stack

- Next.js 16 (App Router)
- TypeScript / React
- Ethers.js v5
- Wagmi v2 + Reown AppKit (wallet connection)
- @arbitrum/sdk (L1↔L2 message tracking)
- @gzeoneth/gov-tracker (proposal lifecycle + delegate indexing)
- TanStack Table + React Query
- Radix UI + Shadcn + Tailwind CSS

## Getting Started

```bash
# Install dependencies
yarn

# Create .env.local with your Reown (WalletConnect) project ID
echo 'NEXT_PUBLIC_REOWN_PROJECT_ID=<your-id>' > .env.local

# Start dev server
yarn dev
```

Get a project ID from [WalletConnect Cloud](https://cloud.walletconnect.com/).

## Commands

```bash
yarn dev        # Development server (port 3000)
yarn build      # Production build
yarn lint       # ESLint with auto-fix
yarn test       # Lint + typecheck + Vitest
```

## Avatar storage

Run `pnpm avatars:reconcile` with the frontend's Blob token and live indexer URL
to count unreferenced managed uploads. After checking the preview, use
`pnpm avatars:reconcile --apply` to remove them. The job collects dated upload
keys only after the indexer has stopped accepting new references to them. It
keeps live images, recent uploads and legacy keys. Verify any uploads reported
as `unverified` after the indexer recovers. Run reconciliation regularly so an
abandoned upload is collected even if its owner never uploads again.

Use the pending cleanup queue for confirmed profile removals or replacements,
including legacy keys. After all serving frontend deployments use the current
avatar writer, run these from the respective repositories using approved
indexer database and Blob credentials. Keep the files outside the checkouts in
a private directory with `umask 077`.

1. In the indexer package, run `pnpm exec tsx scripts/avatar-cleanup.ts list > pending.json`.
   For the next page, pass the last ID as a second argument after `list`.
2. In Tally Zero, preview with `pnpm avatars:reconcile --pending pending.json`.
   After checking the preview, add `--receipt receipt.json` to apply.
3. In the indexer package, run
   `pnpm exec tsx scripts/avatar-cleanup.ts acknowledge receipt.json`.
   The receipt contains only successfully deleted records. Retry any
   unverified items. Dispose of both private files after use.

## License

See upstream [TallyZero](https://github.com/withtally/tally-zero) repository.
