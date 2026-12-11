"use client";

import { useEffect, useState } from "react";
import { T } from "@/components/public-language";

type State = "checking" | "disabled" | "enabled" | "denied" | "unsupported" | "install-on-ios" | "unconfigured" | "check-failed";
const workerUrl = "/sw.js";

function applicationServerKey(value: string) {
  const base64 = (value + "=".repeat((4 - value.length % 4) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

function supportIssue() {
  const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia("(display-mode: standalone)").matches
    || (navigator as Navigator & { standalone?: boolean }).standalone;
  if (appleMobile && !standalone) return "install-on-ios";
  if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) return "unsupported";
  return null;
}

async function getRegistration(scope: string) {
  const registrations = await navigator.serviceWorker.getRegistrations();
  return registrations.find((registration) => registration.scope === new URL(scope, location.origin).href);
}

async function activeRegistration(scope: string) {
  const registration = await navigator.serviceWorker.register(workerUrl, { scope, updateViaCache: "none" });
  if (registration.active) return registration;
  const worker = registration.installing ?? registration.waiting;
  if (!worker) throw new Error("Push worker unavailable");
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error("Push worker timed out")), 8000);
    function finish(error?: Error) {
      window.clearTimeout(timeout);
      worker?.removeEventListener("statechange", inspect);
      if (error) reject(error);
      else resolve();
    }
    function inspect() {
      if (worker?.state === "activated") finish();
      if (worker?.state === "redundant") finish(new Error("Push worker was replaced"));
    }
    worker.addEventListener("statechange", inspect);
    inspect();
  });
  return registration;
}

async function updateDevice(api: string, method: string, subscription: PushSubscription) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(api, {
      method, credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(subscription.toJSON()),
      signal: controller.signal,
    });
  } finally {
    window.clearTimeout(timeout);
  }
}

export function PushNotificationControl({ vapidPublicKey, customer = false }: { vapidPublicKey: string; customer?: boolean }) {
  const [state, setState] = useState<State>("checking");
  const [pending, setPending] = useState(false);
  const [deviceId, setDeviceId] = useState("");
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [actionError, setActionError] = useState("");
  const scope = customer ? "/request-service" : "/";
  const api = customer ? "/api/push-subscriptions?mode=customer" : "/api/push-subscriptions";

  useEffect(() => {
    let active = true;
    async function inspect(): Promise<State> {
      const issue = supportIssue();
      if (issue) return issue;
      if (!vapidPublicKey) return "unconfigured";
      if (Notification.permission === "denied") return "denied";
      // A public form requires opt-in for this submission, even on a previously opted-in browser.
      if (customer) return "disabled";
      const registration = await getRegistration(scope);
      const subscription = await registration?.pushManager.getSubscription();
      if (!subscription) return "disabled";
      const response = await updateDevice(api, "PUT", subscription);
      if (!response.ok) return "check-failed";
      return (await response.json()).enabled ? "enabled" : "disabled";
    }
    inspect().then((status) => { if (active) setState(status); })
      .catch(() => { if (active) setState("check-failed"); });
    return () => { active = false; };
  }, [api, checkAttempt, customer, scope, vapidPublicKey]);

  async function enable() {
    if (pending || !vapidPublicKey) return;
    const issue = supportIssue();
    if (issue) { setState(issue); return; }
    setActionError("");
    setPending(true);
    try {
      const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      if (permission !== "granted") { setState(permission === "denied" ? "denied" : "disabled"); return; }
      const registration = await activeRegistration(scope);
      const options = { userVisibleOnly: true, applicationServerKey: applicationServerKey(vapidPublicKey) };
      let subscription = await registration.pushManager.getSubscription();
      if (subscription && String(new Uint8Array(subscription.options.applicationServerKey ?? new ArrayBuffer(0))) !== String(options.applicationServerKey)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe(options);
      let response = await updateDevice(api, "POST", subscription);
      if (response.status === 409) {
        // A previous browser account may still own this provider endpoint.
        await subscription.unsubscribe();
        subscription = await registration.pushManager.subscribe(options);
        response = await updateDevice(api, "POST", subscription);
      }
      if (!response.ok) throw new Error("Subscription save failed");
      if (customer) setDeviceId((await response.json()).id);
      setState("enabled");
    } catch { setActionError("Unable to enable notifications on this device. Please try again."); }
    finally { setPending(false); }
  }

  async function disable() {
    if (pending) return;
    if (customer) setDeviceId("");
    setActionError("");
    setPending(true);
    try {
      const registration = await getRegistration(scope);
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        const response = await updateDevice(api, "DELETE", subscription);
        if (!response.ok) throw new Error("Subscription removal failed");
      }
      setState("disabled");
      await Promise.allSettled([
        subscription?.unsubscribe(),
        registration?.getNotifications().then((notifications) => notifications.forEach((notification) => notification.close())),
      ]);
    } catch { setActionError("Unable to disable notifications on this device. Please try again."); }
    finally { setPending(false); }
  }

  const message = state === "enabled" ? (customer
    ? deviceId ? "Notifications are enabled for this request." : "Confirmation notifications are off for this request."
    : "Enabled on this device.")
    : state === "denied" ? (customer
      ? "Notification permission was denied. You can change it in your browser settings."
      : "Blocked by your browser. Allow notifications for JWS in your browser settings.")
    : state === "unsupported" ? (customer ? "This browser does not support notifications." : "Unsupported on this browser.")
    : state === "install-on-ios" ? "On iPhone or iPad with iOS 16.4 or later, open JWS in Safari, tap Share, choose Add to Home Screen, then open JWS from its new icon."
    : state === "unconfigured" ? "Browser notifications are unavailable."
    : state === "check-failed" ? "Unable to check whether notifications are enabled on this device."
    : state === "checking" ? "Checking this device…"
    : customer ? "Get an optional confirmation on this device after submitting your request." : "Disabled on this device.";

  return (
    <section className="mt-7 rounded-2xl border border-border bg-white p-5 sm:p-6">
      {customer && <input type="hidden" name="pushDeviceId" value={deviceId} />}
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h2 className="font-semibold"><T text="Browser Notifications" /></h2>
          <p role="status" className="mt-1 text-sm text-muted"><T text={message} /></p>
          {actionError && <p role="alert" className="mt-1 text-sm text-red-700"><T text={actionError} /></p>}
        </div>
        {state === "enabled" ? (
          <button type="button" disabled={pending} onClick={disable} className="min-h-11 shrink-0 rounded-xl border border-border px-5 text-sm font-semibold disabled:opacity-60">
            <T text={pending ? "Disabling…" : "Disable Notifications"} />
          </button>
        ) : state === "check-failed" ? (
          <button type="button" onClick={() => { setState("checking"); setCheckAttempt((attempt) => attempt + 1); }} className="min-h-11 shrink-0 rounded-xl border border-border px-5 text-sm font-semibold">
            <T text="Check Notification Status" />
          </button>
        ) : (
          <button type="button" disabled={pending || state !== "disabled"} onClick={enable} className="min-h-11 shrink-0 rounded-xl bg-primary px-5 text-sm font-semibold disabled:opacity-60">
            <T text={pending ? "Enabling…" : "Enable Notifications"} />
          </button>
        )}
      </div>
    </section>
  );
}
