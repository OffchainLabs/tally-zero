import { Link2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

/** Build the link at click time. A clipboard failure must never leave a
 * previous wallet's link visible after the pair or the proposal changes. */
export function CopyLink({
  href,
  signer,
}: {
  href: () => string;
  signer?: { label: string; short: string };
}) {
  const [manual, setManual] = useState<string | null>(null);
  async function copy() {
    const link = href();
    const id = "copy-pairing-link";
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      if (!signer) toast.dismiss(id);
      setManual(link);
      return;
    }
    setManual(null);
    if (signer) toast.success("Link copied. Send it to " + signer.label + ".");
    else toast.success("Pairing link copied", { id });
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant={signer ? "default" : "outline"}
        className={signer ? undefined : "h-8 gap-1.5 px-2.5 text-xs"}
        data-testid={signer ? "l1-vote-copy-sign-link" : "l1-reg-copy-link"}
        onClick={copy}
      >
        {signer ? (
          "Copy link for " + signer.short
        ) : (
          <>
            <Link2 className="h-4 w-4" aria-hidden /> Copy pairing link
          </>
        )}
      </Button>
      {manual && manual === href() && (
        <label className={signer ? "mt-2 block" : "order-last w-full text-sm"}>
          Couldn&apos;t access the clipboard.{" "}
          {signer
            ? "Copy this signing link manually and send it to " +
              signer.label +
              "."
            : "Copy this pairing link manually."}
          <Input
            className="mt-1.5"
            readOnly
            autoFocus
            value={manual}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
      )}
    </>
  );
}
