import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const cookieName = (customer: boolean) => customer ? "jws-customer-push" : "jws-staff-push";

export function deviceDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function readPushDevice(customer: boolean) {
  const token = (await cookies()).get(cookieName(customer))?.value;
  return token && tokenPattern.test(token) ? deviceDigest(token) : null;
}

export async function issuePushDevice(customer: boolean) {
  const token = randomBytes(32).toString("base64url");
  (await cookies()).set(cookieName(customer), token, {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/",
    maxAge: 30 * 24 * 60 * 60,
  });
  return deviceDigest(token);
}

export async function revokeStaffPushDevice(keepUserId?: number) {
  const digest = await readPushDevice(false);
  if (!digest) return;
  if (keepUserId === undefined) (await cookies()).delete(cookieName(false));
  try {
    const removed = await prisma.staffPushSubscription.deleteMany({
      where: { deviceDigest: digest, ...(keepUserId === undefined ? {} : { userId: { not: keepUserId } }) },
    });
    if (keepUserId !== undefined && removed.count) (await cookies()).delete(cookieName(false));
  } catch {
    console.error("[push] Could not remove staff device during authentication.");
  }
}
