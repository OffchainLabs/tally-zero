"use client";
import { cn } from "@/lib/utils";

import {
  type AddressFormat,
  setAddressFormat,
  useAddressFormat,
} from "@/lib/address-format";

const OPTIONS: { value: AddressFormat; label: string }[] = [
  { value: "short", label: "Short" },
  { value: "full", label: "Full" },
];

/**
 * Switches every address on the page between short and full. Where an address is about to be
 * acted on, it prints in full either way.
 */
export function AddressFormatToggle({ className }: { className?: string }) {
  const format = useAddressFormat();
  return (
    <div
      role="group"
      aria-label="Address format"
      data-testid="address-format-toggle"
      className={cn("inline-flex items-center gap-2 text-xs", className ?? "")}
    >
      <span className="text-muted-foreground">Addresses</span>
      <span className="inline-flex rounded-md border p-0.5">
        {OPTIONS.map((o) => (
          <button
            key={o.value}
            type="button"
            aria-pressed={format === o.value}
            data-testid={`address-format-${o.value}`}
            onClick={() => setAddressFormat(o.value)}
            className={cn(
              "rounded px-2 py-0.5",
              format === o.value
                ? "bg-primary/15 font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {o.label}
          </button>
        ))}
      </span>
    </div>
  );
}
