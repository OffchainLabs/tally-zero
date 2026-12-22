import { notFound } from "next/navigation";
import { Suspense } from "react";

import { env } from "@/env";

import { L1RegistrationSkeleton } from "@/components/l1-voting/L1Registration";
import { RegistrationPrototype } from "@/components/l1-voting/prototype/RegistrationPrototype";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Prototype: Your Voting Power on Ethereum",
  robots: { index: false, follow: false },
};

/**
 * Design prototype of /delegates/l1-registration, for colleagues and future UX work. Hidden on the
 * production deployment (Vercel sets VERCEL_ENV); local dev and preview deployments show it.
 */
export default function L1RegistrationPrototypePage() {
  if (env.VERCEL_ENV === "production") notFound();
  return (
    // Link states put a pair in ?arbitrum= and ?ethereum=, which the page reads.
    <Suspense fallback={<L1RegistrationSkeleton />}>
      <RegistrationPrototype />
    </Suspense>
  );
}
