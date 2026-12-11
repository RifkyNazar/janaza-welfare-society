import "server-only";

import { createECDH } from "node:crypto";
import webPush from "web-push";
import type { Prisma, PushDelivery, PushEvent } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { isAllowedPushEndpoint } from "@/lib/push-endpoint";

const lifetime = 60 * 60_000;
const clickRetention = 7 * 24 * 60 * 60_000;
const maxAttempts = 4;
const lease = 60_000;
type DeliveryKey = Pick<PushDelivery, "event" | "resourceId" | "deviceId">;

export function pushConfigured() {
  return Boolean(vapidDetails());
}

export function browserPushKey() {
  return vapidDetails()?.publicKey ?? "";
}

function vapidDetails() {
  const publicKeyName = "NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY";
  const publicKey = process.env[publicKeyName]?.trim();
  const privateKey = process.env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.WEB_PUSH_VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject || !/^(mailto:|https:\/\/)/.test(subject)) return null;
  try {
    const key = createECDH("prime256v1");
    const privateBytes = Buffer.from(privateKey, "base64url");
    if (privateBytes.length !== 32) return null;
    key.setPrivateKey(privateBytes);
    if (key.getPublicKey().toString("base64url") !== publicKey) return null;
    return { publicKey, privateKey, subject };
  } catch {
    return null;
  }
}

async function enqueue(tx: Prisma.TransactionClient, deliveries: DeliveryKey[]) {
  if (deliveries.length === 0) return;
  const nextAttempt = new Date();
  const expiresAt = new Date(nextAttempt.getTime() + lifetime);
  await tx.pushDelivery.createMany({ data: deliveries.map((delivery) => ({ ...delivery, nextAttempt, expiresAt })), skipDuplicates: true });
}

export async function recordPushDeliveries(tx: Prisma.TransactionClient, record: () => Promise<void>) {
  if (!pushConfigured()) return;
  // MariaDB can preserve the business mutation when only the optional outbox write fails.
  await tx.$executeRaw`SAVEPOINT jws_push_outbox`;
  try {
    await record();
  } catch {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT jws_push_outbox`;
    console.error("[push] Business mutation can commit, but its push deliveries could not be recorded.");
  }
  await tx.$executeRaw`RELEASE SAVEPOINT jws_push_outbox`;
}

export async function queueNewRequestPush(tx: Prisma.TransactionClient, resourceId: number, customerDeviceId: string, deviceDigest: string | null) {
  const [staff, customer] = await Promise.all([
    tx.staffPushSubscription.findMany({
      where: { user: { status: "APPROVED", role: { in: ["ADMIN", "SUPERVISOR"] } } },
      select: { id: true, user: { select: { role: true } } },
    }),
    customerDeviceId && deviceDigest ? tx.customerPushSubscription.findFirst({
      where: { id: customerDeviceId, deviceDigest, expiresAt: { gt: new Date() } }, select: { id: true },
    }) : null,
  ]);
  const deliveries: DeliveryKey[] = staff.map(({ id, user }) => ({
    event: user.role === "ADMIN" ? "ADMIN_REQUEST" : "SUPERVISOR_REQUEST", deviceId: id, resourceId,
  }));
  if (customer) deliveries.push({ event: "CUSTOMER_REQUEST", deviceId: customer.id, resourceId });
  await enqueue(tx, deliveries);
}

export async function queueAssignmentPush(tx: Prisma.TransactionClient, resourceId: number, userId: number) {
  const staff = await tx.staffPushSubscription.findMany({
    where: { userId, user: { status: "APPROVED", role: "EMPLOYEE" } }, select: { id: true },
  });
  await enqueue(tx, staff.map(({ id }) => ({ event: "EMPLOYEE_ASSIGNMENT", deviceId: id, resourceId })));
}

const staffRoles = { ADMIN_REQUEST: "ADMIN", SUPERVISOR_REQUEST: "SUPERVISOR", EMPLOYEE_ASSIGNMENT: "EMPLOYEE" } as const;

async function currentTarget(delivery: DeliveryKey) {
  if (delivery.event === "CUSTOMER_REQUEST") {
    const device = await prisma.customerPushSubscription.findFirst({
      where: { id: delivery.deviceId, expiresAt: { gt: new Date() } },
    });
    return device ? { ...device, userId: null } : null;
  }
  const device = await prisma.staffPushSubscription.findFirst({
    where: { id: delivery.deviceId, user: { status: "APPROVED", role: staffRoles[delivery.event] } },
  });
  if (!device) return null;
  if (delivery.event === "EMPLOYEE_ASSIGNMENT" && !await prisma.taskAssignment.findFirst({
    where: { id: delivery.resourceId, isActive: true, employee: { userId: device.userId } }, select: { id: true },
  })) return null;
  return device;
}

export async function readPushAlert(id: string, customerDigest: string | null, staffIdentity: () => Promise<{ userId: number; digest: string | null }>, click = false) {
  const cutoff = new Date(Date.now() - (click ? clickRetention : 0));
  const delivery = await prisma.pushDelivery.findFirst({ where: { id, expiresAt: { gt: cutoff }, attempts: { gt: 0 } } });
  if (!delivery) return null;
  const target = await currentTarget(delivery);
  if (!target) return null;
  if (delivery.event === "CUSTOMER_REQUEST") {
    if (!customerDigest || target.deviceDigest !== customerDigest) return null;
  } else {
    const staff = await staffIdentity();
    if (target.userId !== staff.userId || (target.deviceDigest && target.deviceDigest !== staff.digest)) return null;
  }

  const { title, body, url } = alertCopy(delivery.event, delivery.resourceId);
  return { title, body, url, staff: target.userId !== null };
}

function alertCopy(event: PushEvent, resourceId: number) {
  if (event === "CUSTOMER_REQUEST") return {
    title: "Service Request Successful",
    body: "Your service request has been submitted successfully. Please use your tracking code to track your request.",
    url: "/track-request",
  };
  if (event === "EMPLOYEE_ASSIGNMENT") return {
    title: "New Task Assigned",
    body: "You have been assigned a new service request. Please sign in to view your task details.",
    url: `/employee/my-tasks/${resourceId}`,
  };
  return {
    title: "New Service Request",
    body: "A new service request has been received. Please sign in to review the request.",
    url: event === "ADMIN_REQUEST" ? `/admin/service-requests/${resourceId}` : `/supervisor/requests/${resourceId}`,
  };
}

async function deliver(delivery: PushDelivery, vapid: NonNullable<ReturnType<typeof vapidDetails>>) {
  const now = Date.now();
  const nextAttempt = delivery.attempts < maxAttempts ? new Date(now + lease) : null;
  const claimed = await prisma.pushDelivery.updateMany({
    where: { id: delivery.id, attempts: delivery.attempts, nextAttempt: delivery.nextAttempt, expiresAt: { gt: new Date(now) } },
    data: { attempts: { increment: 1 }, nextAttempt },
  });
  if (!claimed.count) return;

  let retry = false;
  try {
    const target = await currentTarget(delivery);
    if (target && isAllowedPushEndpoint(target.endpoint)) {
      try {
        await webPush.sendNotification(
          { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
          JSON.stringify({ id: delivery.id }),
          { vapidDetails: vapid, TTL: Math.max(0, Math.floor((delivery.expiresAt.getTime() - Date.now()) / 1000)), urgency: "high", timeout: 8_000, topic: delivery.id.replaceAll("-", "") },
        );
      } catch (error) {
        const status = typeof error === "object" && error && "statusCode" in error ? Number(error.statusCode) : 0;
        if (status === 404 || status === 410) {
          const where = { id: target.id, endpoint: target.endpoint, p256dh: target.p256dh, auth: target.auth, deviceDigest: target.deviceDigest ?? undefined };
          if (delivery.event === "CUSTOMER_REQUEST") await prisma.customerPushSubscription.deleteMany({ where });
          else await prisma.staffPushSubscription.deleteMany({ where: { ...where, deviceDigest: target.deviceDigest } });
        } else {
          retry = !status || status === 408 || status === 429 || status >= 500;
          console.warn("[push] Push provider request failed.", { status, attempt: delivery.attempts + 1 });
        }
      }
    }
  } catch {
    retry = true;
    console.error("[push] Could not process a queued delivery.");
  }
  await prisma.pushDelivery.updateMany({
    where: { id: delivery.id, attempts: delivery.attempts + 1 },
    data: { nextAttempt: retry && delivery.attempts + 1 < maxAttempts ? new Date(now + lease * 2 ** delivery.attempts) : null },
  });
}

export async function drainPushQueue() {
  const vapid = vapidDetails();
  if (!vapid) return;
  const now = new Date();
  const deliveries = await prisma.pushDelivery.findMany({
    where: { nextAttempt: { lte: now }, expiresAt: { gt: now }, attempts: { lt: maxAttempts } },
    orderBy: { nextAttempt: "asc" },
    take: 24,
  });
  for (let offset = 0; offset < deliveries.length; offset += 6) {
    const outcomes = await Promise.allSettled(deliveries.slice(offset, offset + 6).map((delivery) => deliver(delivery, vapid)));
    if (outcomes.some((outcome) => outcome.status === "rejected")) console.error("[push] Could not update a queued delivery.");
  }
}

export async function runPushMaintenance() {
  const now = new Date();
  await Promise.all([
    prisma.pushDelivery.deleteMany({ where: { expiresAt: { lte: new Date(now.getTime() - clickRetention) } } }),
    prisma.customerPushSubscription.deleteMany({ where: { expiresAt: { lte: now } } }),
  ]);
  await drainPushQueue();
}
