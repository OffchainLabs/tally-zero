import { getAddress, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";

import { pairingFrom, registrationHref, registrationPlan } from "./pairing";

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const ARB = addr(0xa1);
const ETH = addr(0xe1);
const OTHER = addr(0x99);

const pairing = (
  arbitrum: `0x${string}`,
  ethereum: `0x${string}`,
  arbitrumNames: `0x${string}` | null,
  ethereumNames: `0x${string}` | null,
  arbitrumSigns = true
) =>
  pairingFrom({
    arbitrum,
    ethereum,
    arbitrumNames,
    ethereumNames,
    arbitrumSigns,
  });

describe("pairingFrom", () => {
  it("needs nothing for one EOA on both chains", () => {
    expect(pairing(ARB, ARB, null, null).status).toBe("same");
    expect(pairing(ARB, ARB, ARB, ARB).status).toBe("same");
  });

  it("doesn't count one address as paired with itself when it's a contract", () => {
    const p = pairing(ARB, ARB, null, null, false);
    expect(p.status).toBe("half");
    expect(p.arbitrumSideOk).toBe(false);
  });

  it("pairs a contract with its own address once each side names it", () => {
    expect(pairing(ARB, ARB, ARB, ARB, false).status).toBe("paired");
    expect(pairing(ARB, ARB, ARB, null, false)).toMatchObject({
      status: "half",
      arbitrumSideOk: true,
      ethereumSideOk: false,
    });
    expect(pairing(ARB, ARB, null, ARB, false).status).toBe("broken");
  });

  it("doesn't call it the same address when either side names someone else", () => {
    expect(pairing(ARB, ARB, OTHER, null).status).toBe("half");
    expect(pairing(ARB, ARB, null, OTHER).status).toBe("half");
  });

  it("is paired when each side names the other", () => {
    expect(pairing(ARB, ETH, ETH, ARB).status).toBe("paired");
  });

  it("is half done with one side or none", () => {
    expect(pairing(ARB, ETH, ETH, null)).toMatchObject({
      status: "half",
      arbitrumSideOk: true,
      ethereumSideOk: false,
    });
    expect(pairing(ARB, ETH, null, null).status).toBe("half");
  });

  it("is broken when Ethereum names the Arbitrum address but it names another", () => {
    expect(pairing(ARB, ETH, OTHER, ARB).status).toBe("broken");
    expect(pairing(ARB, ETH, OTHER, ARB, false).status).toBe("broken");
  });

  it("signs for new snapshots when Ethereum names an EOA that names nobody on Arbitrum One", () => {
    expect(pairing(ARB, ETH, null, ARB)).toMatchObject({
      status: "signing",
      arbitrumSideOk: false,
      ethereumSideOk: true,
    });
    // A contract can't sign, so naming nobody is broken for it.
    expect(pairing(ARB, ETH, null, ARB, false).status).toBe("broken");
  });
});

describe("registrationHref", () => {
  it("opens the registration page on a pair", () => {
    expect(registrationHref({})).toBe("/delegates/l1-registration");
    expect(registrationHref({ arbitrum: ARB, ethereum: ETH })).toBe(
      `/delegates/l1-registration?arbitrum=${ARB}&ethereum=${ETH}`
    );
  });
});

describe("registrationPlan", () => {
  it.each([
    ["an EOA", pairing(ARB, ETH, null, null), "now"],
    [
      "an EOA that names another address",
      pairing(ARB, ETH, OTHER, null),
      "now",
    ],
    ["an existing Ethereum claim", pairing(ARB, ETH, null, ARB), "done"],
  ] as const)(
    "allows signing for %s and keeps the Ethereum claim",
    (_, pair, state) => {
      expect(registrationPlan(pair, ARB, "signature")).toMatchObject({
        bySignature: true,
        handover: false,
        replaces: false,
        steps: [{ chain: "ethereum", state }],
      });
    }
  );

  it.each([
    ["same EOA", pairing(ARB, ARB, null, null)],
    ["same-address Safe", pairing(ARB, ARB, null, null, false)],
    ["contract", pairing(ARB, ETH, null, null, false)],
    ["revocation", pairing(ARB, zeroAddress, OTHER, null)],
    ["registered source", pairing(ARB, ETH, ETH, null)],
  ] as const)("ignores a signature preference for %s", (_, pair) => {
    const plan = registrationPlan(pair, ARB, "signature");
    expect(plan.canChooseMethod).toBe(false);
    expect(plan).toEqual(registrationPlan(pair, ARB));
  });

  it.each([
    ["pending", undefined, []],
    ["self", pairing(ARB, ARB, null, null), []],
    ["undo source", pairing(ARB, ARB, OTHER, null), ["arbitrum:now"]],
    ["undo voter", pairing(ARB, ARB, null, OTHER), ["ethereum:now"]],
    [
      "undo both",
      pairing(ARB, ARB, ETH, OTHER),
      ["arbitrum:now", "ethereum:later"],
    ],
    ["new", pairing(ARB, ETH, null, null), ["arbitrum:now", "ethereum:later"]],
    [
      "source done",
      pairing(ARB, ETH, ETH, null),
      ["arbitrum:done", "ethereum:now"],
    ],
    [
      "voter done",
      pairing(ARB, ETH, null, ARB),
      ["arbitrum:now", "ethereum:done"],
    ],
    ["paired", pairing(ARB, ETH, ETH, ARB), ["arbitrum:done", "ethereum:done"]],
    ["remove", pairing(ARB, zeroAddress, ETH, null), ["arbitrum:now"]],
    ["removed", pairing(ARB, zeroAddress, null, null), []],
  ] as const)("%s", (_, pair, expected) => {
    expect(
      registrationPlan(pair, ARB).steps.map((s) => s.chain + ":" + s.state)
    ).toEqual(expected);
  });

  it.each([
    [
      "names nobody",
      pairing(ARB, ARB, null, null, false),
      ["arbitrum:now", "ethereum:later"],
    ],
    [
      "names another",
      pairing(ARB, ARB, OTHER, null, false),
      ["arbitrum:now", "ethereum:later"],
    ],
    [
      "names itself on Arbitrum One",
      pairing(ARB, ARB, ARB, null, false),
      ["arbitrum:done", "ethereum:now"],
    ],
    [
      "names itself on Ethereum",
      pairing(ARB, ARB, null, ARB, false),
      ["arbitrum:now", "ethereum:done"],
    ],
    [
      "paired",
      pairing(ARB, ARB, ARB, ARB, false),
      ["arbitrum:done", "ethereum:done"],
    ],
  ] as const)(
    "gives a contract paired with its own address both steps (%s)",
    (_, pair, expected) => {
      const plan = registrationPlan(pair, ARB);
      expect(plan.steps.map((s) => s.chain + ":" + s.state)).toEqual(expected);
      expect(plan).toMatchObject({ sameWallet: false, handover: true });
    }
  );

  it("requires handover consent only from the source wallet", () => {
    const pair = pairing(ARB, ETH, OTHER, null);
    expect(registrationPlan(pair, ARB)).toMatchObject({
      replaces: true,
      handover: true,
    });
    expect(registrationPlan(pair, ETH).handover).toBe(false);
    expect(registrationPlan(pair, OTHER).handover).toBe(false);
  });

  it("confirms replacement without handover when removing a claim", () => {
    expect(
      registrationPlan(pairing(ARB, zeroAddress, ETH, null), ARB)
    ).toMatchObject({ replaces: true, handover: false, removed: false });
    expect(
      registrationPlan(pairing(ARB, zeroAddress, null, null), ARB).removed
    ).toBe(true);
  });
});
