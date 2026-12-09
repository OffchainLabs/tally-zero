import { ArrowLeft } from "lucide-react";
import Link from "next/link";

import { SharedDraftView } from "@/components/drafts/SharedDraftView";
import type { Metadata } from "next";

interface SharedDraftPageProps {
  params: Promise<{ slug: string }>;
}

export const metadata: Metadata = {
  title: "Shared Draft",
  description: "A proposal draft shared for review before going on chain.",
  // The slug is the capability: a share link should reach the people the
  // author sent it to, not a search index.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function SharedDraftPage({
  params,
}: SharedDraftPageProps) {
  const { slug } = await params;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <div>
        <Link
          href="/drafts"
          className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Proposal Drafts
        </Link>
        <h1 className="text-3xl font-bold tracking-tight">Shared Draft</h1>
        <p className="mt-2 text-muted-foreground">
          A proposal draft shared for review. Its on-chain submission status
          appears below.
        </p>
      </div>

      <SharedDraftView slug={slug} />
    </div>
  );
}
