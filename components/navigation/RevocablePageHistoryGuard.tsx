"use client";

import { useEffect } from "react";

const sharedDraftPath = /^\/drafts\/shared\/[^/]+\/?$/;
const candidatePath =
  /^\/security-council(?:\/(?:elections\/\d+\/)?contender\/[^/]+)?\/?$/;

export function RevocablePageHistoryGuard() {
  useEffect(() => {
    function refreshPage() {
      const { pathname } = window.location;
      if (!sharedDraftPath.test(pathname) && !candidatePath.test(pathname)) return;
      // Hide the restored content while the server checks whether it is still public.
      const main = document.querySelector("main");
      if (main) main.style.visibility = "hidden";
      window.location.reload();
    }

    function restorePage(event: PageTransitionEvent) {
      if (event.persisted) refreshPage();
    }

    window.addEventListener("popstate", refreshPage);
    window.addEventListener("pageshow", restorePage);
    return () => {
      window.removeEventListener("popstate", refreshPage);
      window.removeEventListener("pageshow", restorePage);
    };
  }, []);

  return null;
}
