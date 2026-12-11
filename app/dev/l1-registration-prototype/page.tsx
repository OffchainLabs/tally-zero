import { notFound } from "next/navigation";

import { env } from "@/env";

import { RegistrationPrototype } from "@/components/l1-voting/prototype/RegistrationPrototype";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Prototype: Your Voting Power on Ethereum | Arbitrum Governance",
  robots: { index: false, follow: false },
};

/**
 * Design prototype of /delegates/l1-registration, for colleagues and future UX work. Hidden on the
 * production deployment (Vercel sets VERCEL_ENV); local dev and preview deployments show it.
 */
export default function L1RegistrationPrototypePage() {
  if (env.VERCEL_ENV === "production") notFound();
  return <RegistrationPrototype />;
}
