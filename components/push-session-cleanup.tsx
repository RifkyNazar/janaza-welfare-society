"use client";

import { useEffect } from "react";

export function PushSessionCleanup() {
  useEffect(() => {
    function clearStaffAlerts(event: SubmitEvent) {
      if (!(event.target instanceof HTMLFormElement) || !event.target.hasAttribute("data-staff-auth")) return;
      if (!("serviceWorker" in navigator)) return;
      void navigator.serviceWorker.getRegistration("/").then(async (registration) => {
        registration?.active?.postMessage("jws-staff-auth-change");
        for (const notification of await registration?.getNotifications() ?? []) notification.close();
      }).catch(() => {});
    }
    document.addEventListener("submit", clearStaffAlerts, true);
    return () => document.removeEventListener("submit", clearStaffAlerts, true);
  }, []);
  return null;
}
