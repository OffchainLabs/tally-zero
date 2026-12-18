"use client";

import { useSyncExternalStore } from "react";

import { STORAGE_KEYS } from "@/config/storage-keys";

/**
 * How addresses print: short (`0x1234…abcd`) to read quickly, or full to check every character.
 * One setting for the whole page, kept in localStorage, so every address changes at once.
 */
export type AddressFormat = "short" | "full";

const listeners = new Set<() => void>();
/** A choice storage couldn't keep (private mode, storage full): it holds until the page reloads. */
let unsaved: AddressFormat | null = null;

function read(): AddressFormat {
  if (unsaved) return unsaved;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.ADDRESS_FORMAT);
    return raw === "full" || raw === JSON.stringify("full") ? "full" : "short";
  } catch {
    return "short";
  }
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEYS.ADDRESS_FORMAT) onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function setAddressFormat(format: AddressFormat) {
  try {
    window.localStorage.setItem(
      STORAGE_KEYS.ADDRESS_FORMAT,
      JSON.stringify(format)
    );
    unsaved = null;
  } catch {
    unsaved = format;
  }
  for (const onChange of listeners) onChange();
}

export function useAddressFormat(): AddressFormat {
  return useSyncExternalStore(subscribe, read, () => "short");
}
