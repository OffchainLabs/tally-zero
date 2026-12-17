import type { ReactNode } from "react";

import { Button } from "@/components/ui/Button";
import { readErrorText } from "@/lib/l1-voting/read-error";

export function ReadFailure({
  testId,
  error,
  retry,
  small,
  children,
  hint,
}: {
  testId: string;
  error?: Error | null;
  retry: () => void;
  small?: boolean;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <div data-testid={testId} className="space-y-2">
      <p className="text-sm text-destructive">
        {children}: {readErrorText(error)}
        {hint}
      </p>
      <Button
        variant="outline"
        size={small ? "sm" : "default"}
        onClick={() => retry()}
      >
        Try again
      </Button>
    </div>
  );
}
