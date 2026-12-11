import { ECDH } from "node:crypto";
import { auth } from "@/auth";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { isAllowedPushEndpoint } from "@/lib/push-endpoint";
import { consumeRateLimit } from "@/lib/rate-limit";
import { issuePushDevice, readPushDevice } from "@/lib/notifications/push-device";
import { pushConfigured, readPushAlert } from "@/lib/notifications/push";

const noStore = { "Cache-Control": "no-store" };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type SubscriptionKeys = { endpoint: string; p256dh: string; auth: string };

function sameSubscription(stored: SubscriptionKeys, submitted: SubscriptionKeys) {
  // MariaDB's text collation can ignore case in provider identifiers and keys.
  return stored.endpoint === submitted.endpoint && stored.p256dh === submitted.p256dh && stored.auth === submitted.auth;
}

async function input(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 2048) { void reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
    const { endpoint, keys } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof endpoint !== "string" || !isAllowedPushEndpoint(endpoint)) return null;
    const p256dh = keys?.p256dh;
    const auth = keys?.auth;
    if (typeof p256dh !== "string" || !/^B[A-Za-z0-9_-]{86}$/.test(p256dh)
      || typeof auth !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(auth)) return null;
    ECDH.convertKey(p256dh, "prime256v1", "base64url");
    if (Buffer.from(auth, "base64url").toString("base64url") !== auth || Buffer.from(p256dh, "base64url").toString("base64url") !== p256dh) return null;
    return { endpoint, p256dh, auth };
  } catch {
    return null;
  }
}

async function approvedStaff() {
  const session = await auth();
  const userId = Number(session?.user.id);
  const role = session?.user.role;
  if (!Number.isSafeInteger(userId) || userId <= 0 || (role !== "ADMIN" && role !== "SUPERVISOR" && role !== "EMPLOYEE")) return null;
  return prisma.user.findFirst({
    where: { id: userId, status: "APPROVED", role },
    select: { id: true },
  });
}

export async function GET(request: Request) {
  const id = request.headers.get("x-jws-push-id");
  if (!id || !uuid.test(id) || request.headers.get("sec-fetch-site") === "cross-site") return new Response(null, { status: 404, headers: noStore });
  const rate = await consumeRateLimit("push-read", { limit: 180, windowMs: 60_000 });
  if (!rate.allowed) return new Response(null, { status: 429, headers: noStore });
  const alert = await readPushAlert(id, await readPushDevice(true), async () => ({
    userId: (await approvedStaff())?.id ?? 0,
    digest: await readPushDevice(false),
  }), request.headers.get("x-jws-push-click") === "1");
  return alert ? Response.json(alert, { headers: noStore }) : new Response(null, { status: 404, headers: noStore });
}

async function mutate(request: Request, operation: "enable" | "disable" | "status") {
  const url = new URL(request.url);
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(process.env.APP_BASE_URL || process.env.AUTH_URL ||
      (process.env.NODE_ENV === "production" ? "https://www.jwskattankudy.lk" : url.origin)).origin;
  } catch {
    return new Response(null, { status: 503 });
  }
  if (request.headers.get("origin") !== expectedOrigin || request.headers.get("sec-fetch-site") === "cross-site") {
    return new Response(null, { status: 403, headers: noStore });
  }
  const rate = await consumeRateLimit("push-device", { limit: 60, windowMs: 60_000 });
  if (!rate.allowed) return new Response(null, { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } });

  const customer = url.searchParams.get("mode") === "customer";
  const user = customer ? null : await approvedStaff();
  if (!customer && !user) return new Response(null, { status: 401 });
  if (operation === "enable" && !pushConfigured()) return new Response(null, { status: 503 });
  const subscription = await input(request);
  if (!subscription) return new Response(null, { status: 400 });

  const digest = await readPushDevice(customer);

  try {
    if (user) {
      const device = await prisma.staffPushSubscription.findUnique({ where: { endpoint: subscription.endpoint } });
      const owned = device && device.userId === user.id && sameSubscription(device, subscription)
        && (device.deviceDigest === digest || device.deviceDigest === null);

      if (operation === "disable") {
        if (owned) await prisma.staffPushSubscription.deleteMany({
          where: { id: device.id, userId: user.id, deviceDigest: device.deviceDigest },
        });
        return Response.json({ enabled: false }, { headers: noStore });
      }

      if (owned && device.deviceDigest === null) {
        const deviceDigest = digest ?? await issuePushDevice(false);
        const bound = await prisma.staffPushSubscription.updateMany({
          where: { id: device.id, userId: user.id, deviceDigest: null }, data: { deviceDigest },
        });
        if (!bound.count && operation === "enable") return new Response(null, { status: 409, headers: noStore });
        return Response.json({ enabled: Boolean(bound.count) }, { headers: noStore });
      }

      if (operation === "status" || owned) {
        return Response.json({ enabled: Boolean(owned) }, { headers: noStore });
      }
      if (device) return new Response(null, { status: 409, headers: noStore });
      const deviceDigest = digest ?? await issuePushDevice(false);
      await prisma.staffPushSubscription.create({ data: { ...subscription, userId: user.id, deviceDigest } });
      return Response.json({ enabled: true }, { headers: noStore });
    }

    const device = await prisma.customerPushSubscription.findUnique({ where: { endpoint: subscription.endpoint } });
    const owned = device && digest && device.deviceDigest === digest && sameSubscription(device, subscription);
    if (operation === "disable") {
      if (owned) await prisma.customerPushSubscription.deleteMany({ where: { id: device.id, deviceDigest: digest } });
      return Response.json({ enabled: false }, { headers: noStore });
    }
    if (operation === "status") {
      const enabled = Boolean(owned && device.expiresAt > new Date());
      return Response.json({ enabled, id: enabled ? device?.id : undefined }, { headers: noStore });
    }
    if (device && !owned) return new Response(null, { status: 409, headers: noStore });

    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60_000);
    const saved = device
      ? await prisma.customerPushSubscription.update({ where: { id: device.id }, data: { expiresAt }, select: { id: true } })
      : await prisma.customerPushSubscription.create({
        data: { ...subscription, deviceDigest: digest ?? await issuePushDevice(true), expiresAt }, select: { id: true },
      });
    return Response.json({ enabled: true, id: saved.id }, { headers: noStore });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2025"].includes(error.code)) {
      return new Response(null, { status: 409, headers: noStore });
    }
    throw error;
  }
}

export function POST(request: Request) { return mutate(request, "enable"); }
export function PUT(request: Request) { return mutate(request, "status"); }
export function DELETE(request: Request) { return mutate(request, "disable"); }
