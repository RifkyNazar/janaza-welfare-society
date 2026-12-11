import { timingSafeEqual } from "node:crypto";
import { runPushMaintenance } from "@/lib/notifications/push";

export async function POST(request: Request) {
  const secret = process.env.JWS_PUSH_MAINTENANCE_SECRET;
  if (!secret || secret.length < 32) return new Response(null, { status: 503 });
  const expected = Buffer.from("Bearer " + secret);
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return new Response(null, { status: 401 });
  await runPushMaintenance();
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
