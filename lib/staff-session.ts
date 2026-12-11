import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";

export const staffSessionSeconds = 30 * 24 * 60 * 60;
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");

export async function createStaffSession(userId: number) {
  const secret = randomBytes(32).toString("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + staffSessionSeconds * 1000);
  await prisma.$transaction([
    prisma.staffSession.deleteMany({ where: { userId, expiresAt: { lte: now } } }),
    prisma.staffSession.create({ data: { id: digest(secret), userId, expiresAt } }),
  ]);
  return { secret, expiresAt };
}

export async function getStaffSessionExpiry(secret: string, userId: number, role: "ADMIN" | "SUPERVISOR") {
  const session = await prisma.staffSession.findFirst({
    where: { id: digest(secret), userId, expiresAt: { gt: new Date() }, user: { role, status: "APPROVED" } },
    select: { expiresAt: true },
  });
  return session?.expiresAt ?? null;
}

export async function revokeStaffSession(secret: string) {
  await prisma.staffSession.deleteMany({ where: { id: digest(secret) } });
}
