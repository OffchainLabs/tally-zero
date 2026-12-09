"use client";

import { useEffect } from "react";

const sharedDraftPath = /^\/drafts\/shared\/[^/]+\/?$/;

export function RevocablePageHistoryGuard() {
  useEffect(() => {
    function refreshPage() {
      if (!sharedDraftPath.test(window.location.pathname)) return;
      // Hide the restored content while the server checks the share link.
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
