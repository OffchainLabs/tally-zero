// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { STORAGE_KEYS } from "@/config/storage-keys";

import { setAddressFormat, useAddressFormat } from "./address-format";

// Node's own `localStorage` global is undefined without --localstorage-file and hides jsdom's.
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, String(value));
    },
  };
}

function Shown() {
  return <span data-testid="format">{useAddressFormat()}</span>;
}

describe("address format", () => {
  let storage: Storage;
  beforeEach(() => {
    storage = memoryStorage();
    Object.defineProperty(window, "localStorage", {
      value: storage,
      configurable: true,
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    // Saves, so a choice kept in memory doesn't carry into the next test.
    setAddressFormat("short");
  });

  it("is short until someone picks full", () => {
    render(<Shown />);
    expect(screen.getByTestId("format").textContent).toBe("short");
  });

  it("switches every reader at once and keeps the choice", () => {
    render(
      <>
        <Shown />
        <Shown />
      </>
    );
    act(() => setAddressFormat("full"));
    expect(screen.getAllByTestId("format").map((el) => el.textContent)).toEqual(
      ["full", "full"]
    );
    expect(storage.getItem(STORAGE_KEYS.ADDRESS_FORMAT)).toBe(
      JSON.stringify("full")
    );
  });

  it("reads a choice made earlier", () => {
    storage.setItem(STORAGE_KEYS.ADDRESS_FORMAT, "full");
    render(<Shown />);
    expect(screen.getByTestId("format").textContent).toBe("full");
  });

  it("follows a choice made in another tab", () => {
    render(<Shown />);
    storage.setItem(STORAGE_KEYS.ADDRESS_FORMAT, "full");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: STORAGE_KEYS.ADDRESS_FORMAT })
      );
    });
    expect(screen.getByTestId("format").textContent).toBe("full");
  });

  it("still switches when storage can't be written", () => {
    vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    render(<Shown />);
    act(() => setAddressFormat("full"));
    expect(screen.getByTestId("format").textContent).toBe("full");
  });
});
