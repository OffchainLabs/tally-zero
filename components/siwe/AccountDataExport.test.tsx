// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { AccountDataExport } from "./AccountDataExport";

const { useSiwe, exportAccountData } = vi.hoisted(() => ({
  useSiwe: vi.fn(),
  exportAccountData: vi.fn(),
}));
vi.mock("@/hooks/use-siwe", () => ({ useSiwe }));
vi.mock("@/lib/siwe/client", () => ({ siweApi: { exportAccountData } }));
vi.mock("./SiweGate", () => ({ SiweAction: () => <button>Sign in</button> }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("requires sign-in before showing the download control", () => {
  useSiwe.mockReturnValue({ session: null, isLoadingSession: false });
  render(<AccountDataExport />);
  expect(screen.getByRole("button", { name: "Sign in" })).toBeDefined();
  expect(
    screen.queryByRole("button", { name: "Download account data" })
  ).toBeNull();
  expect(exportAccountData).not.toHaveBeenCalled();
});

it("starts the JSON download for the active wallet", async () => {
  vi.useFakeTimers();
  useSiwe.mockReturnValue({
    session: { address: "0xabc", privacyControlsAvailable: true },
  });
  const file = new Blob(['{"version":1}'], { type: "application/json" });
  exportAccountData.mockResolvedValue(file);
  const createObjectURL = vi.fn(() => "blob:synthetic");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    }
  );
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("tally-zero-account-data.json");
    });
  render(<AccountDataExport />);

  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Download account data" })
    );
  });

  expect(createObjectURL).toHaveBeenCalledWith(file);
  expect(click).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1_000);
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:synthetic");
});

it("discards an in-flight export when the selected wallet changes", async () => {
  useSiwe.mockReturnValue({
    session: { address: "0xabc", privacyControlsAvailable: true },
  });
  let finish!: (file: Blob) => void;
  exportAccountData.mockReturnValue(
    new Promise<Blob>((resolve) => {
      finish = resolve;
    })
  );
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => {});
  const view = render(<AccountDataExport />);
  fireEvent.click(
    screen.getByRole("button", { name: "Download account data" })
  );
  const [address, signal] = exportAccountData.mock.calls[0];
  expect(address).toBe("0xabc");
  expect(signal.aborted).toBe(false);

  useSiwe.mockReturnValue({
    session: { address: "0xdef", privacyControlsAvailable: true },
  });
  view.rerender(<AccountDataExport />);
  expect(signal.aborted).toBe(true);
  await act(() => finish(new Blob(["{}"], { type: "application/json" })));
  expect(click).not.toHaveBeenCalled();
});
