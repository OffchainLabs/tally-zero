import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { isAddress } from "viem";

import { ContenderProfileLoader } from "@/components/election/ContenderProfileLoader";
import { contenderPath } from "@/lib/election-profile";
import { pageMetadata } from "@/lib/seo";
import { resolveContenderPage } from "@/lib/tally-data/server";
import type { Metadata } from "next";

interface ElectionContenderPageProps {
  params: Promise<{ electionIndex: string; address: string }>;
}

export async function generateMetadata({
  params,
}: ElectionContenderPageProps): Promise<Metadata> {
  const { electionIndex, address } = await params;
  if (!/^\d+$/.test(electionIndex) || !isAddress(address, { strict: false })) {
    notFound();
  }
  return pageMetadata({
    title: `Security Council Election #${electionIndex} Candidate Profile`,
    description:
      "View a candidate's profile for one Arbitrum Security Council election.",
    path: contenderPath(address, Number(electionIndex)),
  });
}

export const dynamic = "force-dynamic";

export default async function ElectionContenderPage({
  params,
}: ElectionContenderPageProps) {
  const { electionIndex: rawIndex, address } = await params;
  if (!/^\d+$/.test(rawIndex) || !isAddress(address, { strict: false })) {
    notFound();
  }
  const electionIndex = Number(rawIndex);
  const selection = await resolveContenderPage(address, electionIndex);
  if (selection.kind === "redirect") {
    redirect(contenderPath(address, selection.electionIndex));
  }
  const { candidate, registrationSnapshot } =
    selection.kind === "show"
      ? selection
      : { candidate: null, registrationSnapshot: null };

  return (
    <div className="space-y-6 pb-8 pt-6 md:pb-12 md:pt-10 lg:py-16">
      <div className="container flex flex-col gap-6">
        <div>
          <Link
            href="/security-council"
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-primary transition-colors mb-4"
          >
            <ArrowLeft className="h-4 w-4" />
            Back to Elections
          </Link>
          <h1 className="text-3xl font-bold tracking-tight md:text-4xl">
            Candidate Profile
          </h1>
          <p className="text-muted-foreground mt-2">
            Security Council Election #{electionIndex + 1}
          </p>
        </div>

        <ContenderProfileLoader
          address={address}
          initialCandidate={candidate}
          registrationSnapshot={registrationSnapshot}
        />
      </div>
    </div>
  );
}
