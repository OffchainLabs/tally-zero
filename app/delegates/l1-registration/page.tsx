import { Suspense } from "react";

import {
  L1Registration,
  L1RegistrationSkeleton,
} from "@/components/l1-voting/L1Registration";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Pair Your Ethereum Address | Arbitrum Governance",
  description:
    "Pair the Arbitrum One address that holds your votes with the Ethereum address you vote from on L1 proposals.",
  // Shows the connected wallet's setup; nothing to index.
  robots: { index: false, follow: true },
};

export default function L1RegistrationPage() {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h1 className="text-3xl font-bold tracking-tight">
          Pair Your Ethereum Address
        </h1>
        <p className="text-muted-foreground">
          Proposals voted on Ethereum use your Arbitrum One votes. If the
          address that holds them (a Safe, for example) isn&apos;t the one you
          vote from on Ethereum, pair the two here.
        </p>
      </div>
      {/* Reads ?arbitrum= and ?ethereum= from links like the vote panel's. */}
      <Suspense fallback={<L1RegistrationSkeleton />}>
        <L1Registration />
      </Suspense>
    </div>
  );
}
