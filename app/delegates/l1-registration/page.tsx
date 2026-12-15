import { Suspense } from "react";

import {
  L1Registration,
  L1RegistrationSkeleton,
} from "@/components/l1-voting/L1Registration";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Your Voting Power on Ethereum | Arbitrum Governance",
  description:
    "Choose which Arbitrum One voting power your Ethereum wallet votes with on proposals voted on Ethereum.",
  // Shows the connected wallet's setup; nothing to index.
  robots: { index: false, follow: true },
};

export default function L1RegistrationPage() {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-3xl font-bold tracking-tight">
          Your Voting Power on Ethereum
        </h1>
        <p className="text-muted-foreground">
          Most proposals are voted on Arbitrum One and don&apos;t need this.
          Proposals voted on Ethereum count Arbitrum One voting power. By
          default your wallet votes there with its own. Here you can vote with
          another address&apos;s voting power, such as a Safe&apos;s, or let
          another Ethereum wallet vote with yours.
        </p>
      </div>
      {/* Reads ?arbitrum= and ?ethereum= from links like the vote panel's. */}
      <Suspense fallback={<L1RegistrationSkeleton />}>
        <L1Registration />
      </Suspense>
    </div>
  );
}
