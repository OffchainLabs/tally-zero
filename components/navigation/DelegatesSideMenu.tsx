"use client";

import { Landmark, UserPlus, Users, Vote } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { isLocalChainsEnabled, l1VotingChainId } from "@/config/chains";
import { knownDeployment } from "@/lib/l1-voting/deployment";
import { REGISTRATION_PATH } from "@/lib/l1-voting/pairing";
import { cn } from "@lib/utils";

interface SideMenuItem {
  href: string;
  title: string;
  icon: typeof Users;
}

const allItems: SideMenuItem[] = [
  { href: "/delegates", title: "Delegates", icon: Users },
  { href: "/delegates/my-delegation", title: "My Delegation", icon: Vote },
  {
    href: "/delegates/register",
    title: "Create Delegate Profile",
    icon: UserPlus,
  },
  {
    href: REGISTRATION_PATH,
    title: "Ethereum Voting",
    icon: Landmark,
  },
];

export function DelegatesSideMenu() {
  const pathname = usePathname();
  // Ethereum voting shows where its deployment is pinned, and on local chains. Deciding that makes
  // no request: the registration page checks the deployment against the chain itself.
  const items =
    knownDeployment(l1VotingChainId()) || isLocalChainsEnabled()
      ? allItems
      : allItems.filter((item) => item.href !== REGISTRATION_PATH);

  // Longest matching href wins, so "/delegates" stays active on the explorer
  // and on individual delegate pages while its siblings claim their own routes.
  // A hidden entry still claims its route, so "/delegates" doesn't light up there.
  // Adding a route is a one-line edit to `allItems` above.
  const activeHref = allItems.reduce(
    (best, item) =>
      pathname.startsWith(item.href) && item.href.length > best.length
        ? item.href
        : best,
    allItems[0].href
  );

  const linkClassName = (active: boolean) =>
    cn(
      "flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium transition-all duration-200 whitespace-nowrap",
      "hover:bg-primary/20 dark:hover:bg-primary/25 hover:text-foreground",
      active
        ? "text-foreground bg-primary/20 dark:bg-primary/25"
        : "text-foreground/60"
    );

  return (
    <nav
      aria-label="Delegates section"
      className="glass-subtle backdrop-blur rounded-xl p-2 flex flex-row md:flex-col gap-1 overflow-x-auto md:overflow-visible"
    >
      {items.map((item) => {
        const active = item.href === activeHref;
        const Icon = item.icon;

        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={linkClassName(active)}
          >
            <Icon className="h-4 w-4 shrink-0" />
            <span>{item.title}</span>
          </Link>
        );
      })}
    </nav>
  );
}
