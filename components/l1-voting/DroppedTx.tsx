import { Button } from "@/components/ui/Button";

/** The way out of a sent transaction that never lands. Only its sender can tell. */
export function DroppedTx({ onForget }: { onForget: () => void }) {
  return (
    <details>
      <summary className="cursor-pointer">Cancelled or dropped?</summary>
      <p>
        Check the transaction in your wallet first. If it is still pending,
        sending again could create a duplicate.
      </p>
      <Button
        type="button"
        variant="outline"
        className="h-auto min-h-10 whitespace-normal"
        onClick={onForget}
      >
        I verified it was cancelled or dropped
      </Button>
    </details>
  );
}
