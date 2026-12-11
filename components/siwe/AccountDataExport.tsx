"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/Button";
import { useSiwe } from "@/hooks/use-siwe";
import { siweApi } from "@/lib/siwe/client";

import { SiweAction } from "./SiweGate";

function DownloadButton({ address }: { address: string }) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const file = await siweApi.exportAccountData(address, controller.signal);
      if (controller.signal.aborted) return;

      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = "tally-zero-account-data.json";
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not export account data."
        );
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button variant="outline" disabled={busy} onClick={download}>
        {busy ? "Preparing download…" : "Download account data"}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export function AccountDataExport() {
  const { session, isLoadingSession } = useSiwe();
  return (
    <section id="account-data" className="my-6 space-y-3 scroll-mt-24">
      <h2 className="text-xl font-medium">Your account data</h2>
      <p>
        Download a JSON copy of the delegate profile, saved drafts, candidate
        profile versions, and session activity stored for your wallet.
      </p>
      {session?.privacyControlsAvailable ? (
        <DownloadButton key={session.address} address={session.address} />
      ) : session ? (
        <p>Account download is temporarily unavailable.</p>
      ) : isLoadingSession ? null : (
        <SiweAction />
      )}
    </section>
  );
}
