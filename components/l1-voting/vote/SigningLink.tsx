import { Check } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import {
  type Address,
  getAddress,
  isAddress,
  isAddressEqual,
  zeroAddress,
} from "viem";

import { useAddressFormat } from "@/lib/address-format";
import { registrationHref } from "@/lib/l1-voting/pairing";
import { cn } from "@/lib/utils";
import { CopyLink } from "../CopyLink";

import {
  Addr,
  addressText,
  type CopyCtx,
  PAIRING_WAIT,
  short,
} from "./VoteStatus";

/** Query parameters of the link a voter sends its EOA delegate to sign for it on a proposal. */
const SIGN_FOR_PARAM = "l1SignFor";
const SIGN_DELEGATE_PARAM = "l1Delegate";

function readSignLink(query: URLSearchParams) {
  const voter = query.get(SIGN_FOR_PARAM);
  const delegate = query.get(SIGN_DELEGATE_PARAM);
  if (voter === zeroAddress || delegate === zeroAddress) return null;
  return voter && delegate && isAddress(voter) && isAddress(delegate)
    ? { voter: getAddress(voter), delegate: getAddress(delegate) }
    : null;
}

/** This page, with the parameters that open signing for `voter` when `delegate` connects. */
function signLinkHref(
  location: Pick<Location, "origin" | "pathname" | "search">,
  delegate: Address,
  voter: Address
): string {
  const query = new URLSearchParams(location.search);
  query.set(SIGN_FOR_PARAM, voter);
  query.set(SIGN_DELEGATE_PARAM, delegate);
  return `${location.origin}${location.pathname}?${query.toString()}`;
}

/**
 * The delegate's signature is needed and the connected wallet isn't the delegate: an EOA
 * delegate voting from another Ethereum address, with no Arbitrum One claim naming it at the
 * snapshot. Only the delegate's key can sign, so the voter sends it a link that opens this panel
 * signing for the voter; then the voter pairs on Ethereum and votes.
 */
export function NeedsDelegateSignature({
  ctx,
  namedSince,
  namesOther,
}: {
  ctx: CopyCtx;
  /** The delegate names this address on Arbitrum One now: it did so after the snapshot. */
  namedSince: boolean;
  /** Another Ethereum address the delegate names on Arbitrum One now. */
  namesOther: Address | null;
}) {
  const format = useAddressFormat();
  const delegate = addressText(ctx.delegate, format);
  return (
    <div
      data-testid="l1-vote-needs-delegate"
      className="space-y-2 text-sm [overflow-wrap:anywhere]"
    >
      <p className="font-medium">
        {delegate} has to sign for this address first
      </p>
      <p className="text-muted-foreground">
        {namedSince ? (
          <>
            {delegate} named this address on Arbitrum One too late for this
            proposal&apos;s snapshot, so it can authorize this address by
            signing a free message.
          </>
        ) : namesOther ? (
          <>
            {delegate} names {addressText(namesOther, format)} on Arbitrum One.
            Its signature can authorize this address instead only if it is
            recorded on Ethereum first. Only the first authorization recorded on
            Ethereum for a snapshot counts.
          </>
        ) : (
          <>
            {delegate} hasn&apos;t named this address on Arbitrum One. It can
            authorize this address by signing a free message.
          </>
        )}{" "}
        The signature covers every proposal that uses this Arbitrum One
        snapshot.
      </p>
      <SigningLinkSteps
        me="voter"
        delegate={ctx.delegate}
        voter={ctx.voter}
        at={1}
        paired={namedSince}
        copy={
          <CopyLink
            href={() => signLinkHref(window.location, ctx.delegate, ctx.voter)}
            signer={{ label: delegate, short: short(ctx.delegate) }}
          />
        }
      />
    </div>
  );
}

/**
 * The signing-link flow, the same three steps for both sides: the voter sends the link, the
 * delegate signs and submits, the voter pairs and votes. `at` is the step now due (4: all done).
 */
export function SigningLinkSteps({
  me,
  delegate,
  voter,
  at,
  copy,
  namesNow,
  paired,
}: {
  me: "voter" | "delegate";
  delegate: Address;
  voter: Address;
  at: 1 | 2 | 3 | 4;
  copy?: ReactNode;
  /** The delegate's own side: another Ethereum address it names on Arbitrum One now. */
  namesNow?: Address | null;
  /** The delegate names the voter on Arbitrum One already: nothing to pair for later proposals. */
  paired?: boolean;
}) {
  const format = useAddressFormat();
  const d = me === "delegate" ? "you" : addressText(delegate, format);
  const v = me === "voter" ? "you" : addressText(voter, format);
  const steps: ReactNode[] = [
    me === "voter" ? (
      <>
        Send {d} this proposal&apos;s signing link.
        {copy && <span className="mt-1 block">{copy}</span>}
      </>
    ) : (
      <>
        This link asks you to let <Addr value={voter} on="ethereum" full />{" "}
        vote.
      </>
    ),
    me === "delegate" ? (
      <>
        You sign a free message and submit the proofs below: 1 signature and 1
        Ethereum transaction. Only the first authorization recorded on Ethereum
        for a snapshot counts. If your signature is the first, only{" "}
        <Addr value={voter} on="ethereum" full /> can vote with this voting
        power on this proposal, and on any other proposal that reads the same
        Arbitrum One snapshot. That can&apos;t be undone. Anyone can submit the
        signature and it has no expiry.
        {namesNow && (
          <span
            data-testid="l1-vote-sign-overrides"
            className="mt-2 block rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-foreground"
          >
            On Arbitrum One you name <Addr value={namesNow} on="ethereum" /> as
            your Ethereum address now. Your signature lets{" "}
            <Addr value={voter} on="ethereum" full /> vote instead of{" "}
            <Addr value={namesNow} on="ethereum" /> on this proposal, and on any
            other proposal that reads the same Arbitrum One snapshot, only if it
            is recorded on Ethereum first.
          </span>
        )}
      </>
    ) : (
      <>
        {d} connects its wallet, opens the link, signs and submits: 1 signature
        and 1 Ethereum transaction.
      </>
    ),
    me === "voter" ? (
      <>
        Once {d} is done, come back through the same link with this address to
        pair (once) and vote. If you keep this page open, it updates by itself.
      </>
    ) : (
      <>
        {v} opens this proposal from this link, pairs with your address on
        Ethereum (once) and votes.
      </>
    ),
  ];
  return (
    <div className="space-y-2 [overflow-wrap:anywhere]">
      <ol className="space-y-2" data-testid="l1-vote-signing-steps">
        {steps.map((text, i) => {
          const n = i + 1;
          const state = n < at ? "done" : n === at ? "now" : "later";
          return (
            <li
              key={n}
              data-state={state}
              className="flex items-start gap-2 text-sm"
            >
              <span
                className={cn(
                  "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                  state === "done"
                    ? "bg-green-600 text-white"
                    : state === "now"
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                )}
              >
                {state === "done" ? (
                  <Check className="h-3 w-3" strokeWidth={3} />
                ) : (
                  n
                )}
              </span>
              <span
                className={
                  state === "now" ? "flex-1" : "flex-1 text-muted-foreground"
                }
              >
                {text}
              </span>
            </li>
          );
        })}
      </ol>
      {!paired && (
        <p className="text-xs text-muted-foreground">
          To skip this on future proposals,{" "}
          {me === "delegate"
            ? `name ${v} as your Ethereum address`
            : `${addressText(delegate, format)} names ${addressText(voter, format)}`}{" "}
          on Arbitrum One. That takes {PAIRING_WAIT} to count on Ethereum.{" "}
          <Link
            href={registrationHref({
              arbitrum: delegate,
              ethereum: voter,
              method: "register",
            })}
            className="underline"
          >
            Pair on Arbitrum One
          </Link>
        </p>
      )}
    </div>
  );
}

/** Only the named delegate can authorize a different voter on this link. */
export function useSigningLink(
  address: Address | undefined,
  params: URLSearchParams
) {
  const [signLinkDismissed, setSignLinkDismissed] = useState(false);
  const activeSignLink = signLinkDismissed ? null : readSignLink(params);
  const authorizeFor: Address | null =
    activeSignLink &&
    address &&
    isAddressEqual(activeSignLink.delegate, address) &&
    !isAddressEqual(activeSignLink.voter, address)
      ? activeSignLink.voter
      : null;

  return {
    activeSignLink,
    authorizeFor,
    dismissSignLink: () => setSignLinkDismissed(true),
  };
}
