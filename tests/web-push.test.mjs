import assert from "node:assert/strict";
import test from "node:test";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import webPush from "web-push";
import { loadServerModule } from "./load-server-module.mjs";

const keys = webPush.generateVAPIDKeys();
process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
process.env.WEB_PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
process.env.WEB_PUSH_VAPID_SUBJECT = "mailto:qa@example.invalid";
process.env.APP_BASE_URL = "https://jws.example.invalid";
const endpoint = loadServerModule("lib/push-endpoint.ts");

function fixture() {
  const staff = [
    { id: "admin-a", role: "ADMIN", userId: 1 },
    { id: "admin-b", role: "ADMIN", userId: 1 },
    { id: "supervisor", role: "SUPERVISOR", userId: 2 },
    { id: "employee", role: "EMPLOYEE", userId: 3 },
    { id: "unrelated", role: "EMPLOYEE", userId: 4 },
    { id: "disabled", role: "ADMIN", userId: 5, status: "DISABLED" },
  ].map((row) => ({ status: "APPROVED", deviceDigest: row.id, endpoint: "https://fcm.googleapis.com/fcm/send/" + row.id, p256dh: "test", auth: "test", ...row }));
  const customers = [{ id: "customer", deviceDigest: "customer-a", endpoint: "https://web.push.apple.com/customer", expiresAt: new Date(Date.now() + 60_000) }];
  const tasks = new Map([[21, 3], [22, 4]]);
  const rows = [];
  const outputs = [];
  const failures = new Map();
  const matches = (row, where) => Object.entries(where).every(([field, value]) => {
    if (value === undefined) return true;
    if (field === "user") return row.status === value.status && (value.role?.in?.includes(row.role) || row.role === value.role);
    if (field === "employee") return row.userId === value.userId;
    if (value instanceof Date) return row[field]?.getTime() === value.getTime();
    if (value && typeof value === "object") return Object.entries(value).every(([op, comparison]) => {
      const actual = row[field];
      if (actual == null) return false;
      if (op === "gt") return actual > comparison;
      if (op === "lt") return actual < comparison;
      if (op === "lte") return actual <= comparison;
      throw Error(op);
    });
    return row[field] === value;
  });
  const storage = (records) => ({
    findMany: async ({ where, take }) => records.filter((row) => matches(row, where)).slice(0, take).map((row) => ({ ...row, user: { role: row.role } })),
    findFirst: async ({ where }) => records.find((row) => matches(row, where)) ?? null,
    deleteMany: async ({ where }) => {
      for (let i = records.length - 1; i >= 0; i--) if (matches(records[i], where)) records.splice(i, 1);
    },
  });
  const prisma = {
    staffPushSubscription: storage(staff),
    customerPushSubscription: storage(customers),
    taskAssignment: { findFirst: async ({ where }) => tasks.get(where.id) === where.employee.userId ? { id: where.id } : null },
    pushDelivery: {
      ...storage(rows),
      createMany: async ({ data, skipDuplicates }) => {
        assert.equal(skipDuplicates, true);
        for (const row of data) if (!rows.some((item) => item.event === row.event && item.resourceId === row.resourceId && item.deviceId === row.deviceId)) {
          rows.push({ ...row, id: randomUUID(), attempts: 0, nextAttempt: new Date() });
        }
      },
      updateMany: async ({ where, data }) => {
        const row = rows.find((item) => matches(item, where));
        if (row) {
          if (data.attempts) row.attempts += data.attempts.increment;
          row.nextAttempt = data.nextAttempt;
        }
        return { count: Number(Boolean(row)) };
      },
    },
  };
  const push = loadServerModule("lib/notifications/push.ts", {
    "@/lib/prisma": { prisma },
    "@/lib/push-endpoint": endpoint,
    "web-push": { sendNotification: async (target, body, options) => {
      const id = target.endpoint.split("/").pop();
      outputs.push({ id, body: JSON.parse(body), options });
      if (failures.has(id)) throw { statusCode: failures.get(id) };
    } },
  });
  return { staff, customers, tasks, rows, outputs, failures, prisma, push };
}

test("new request selects authorized staff devices plus only the anonymous device that owns its proof", async () => {
  const { prisma, push, rows, outputs } = fixture();
  await push.queueNewRequestPush(prisma, 7, "customer", "someone-else");
  assert.deepEqual(rows.map((row) => row.deviceId), ["admin-a", "admin-b", "supervisor"]);
  await push.queueNewRequestPush(prisma, 7, "customer", "customer-a");
  await push.queueNewRequestPush(prisma, 7, "customer", "customer-a");
  assert.equal(rows.length, 4);
  await Promise.all([push.drainPushQueue(), push.drainPushQueue()]);
  assert.deepEqual(outputs.map(({ id }) => id).sort(), ["admin-a", "admin-b", "customer", "supervisor"]);
  assert.ok(outputs.every(({ body }) => Object.keys(body).join() === "id"));
  const read = (device, proof, userId, digest) =>
    push.readPushAlert(rows.find((row) => row.deviceId === device).id, proof, async () => ({ userId, digest }));
  assert.deepEqual(await read("customer", "customer-a", 0), {
    title: "Service Request Successful", body: "Your service request has been submitted successfully. Please use your tracking code to track your request.", url: "/track-request", staff: false,
  });
  assert.equal(await read("customer", "someone-else", 0), null);
  assert.equal((await read("admin-a", null, 1, "admin-a")).url, "/admin/service-requests/7");
  const supervisor = await read("supervisor", null, 2, "supervisor");
  assert.deepEqual(supervisor, {
    title: "New Service Request", body: "A new service request has been received. Please sign in to review the request.", url: "/supervisor/requests/7", staff: true,
  });
  assert.equal(await read("admin-a", null, 2, "admin-a"), null);
  assert.equal(await read("admin-a", null, 1, "admin-b"), null);
  assert.equal(await read("admin-a", null, 0, "admin-a"), null);
  const adminRow = rows.find((row) => row.deviceId === "admin-a");
  adminRow.expiresAt = new Date(Date.now() - 60_000);
  const staffIdentity = async () => ({ userId: 1, digest: "admin-a" });
  assert.equal(await push.readPushAlert(adminRow.id, null, staffIdentity), null);
  assert.equal((await push.readPushAlert(adminRow.id, null, staffIdentity, true)).url, "/admin/service-requests/7");
});

test("reassignment retires the former employee alert and targets only the newly assigned employee", async () => {
  const { prisma, push, tasks, rows, outputs } = fixture();
  await push.queueAssignmentPush(prisma, 21, 3);
  await push.drainPushQueue();
  assert.deepEqual(outputs.map(({ id }) => id), ["employee"]);
  assert.equal((await push.readPushAlert(rows[0].id, null, async () => ({ userId: 3, digest: "employee" }))).url, "/employee/my-tasks/21");
  tasks.delete(21);
  await push.queueAssignmentPush(prisma, 22, 4);
  await push.drainPushQueue();
  assert.deepEqual(outputs.map(({ id }) => id), ["employee", "unrelated"]);
  assert.equal(await push.readPushAlert(rows[0].id, null, async () => ({ userId: 3, digest: "employee" })), null);
});

test("404 and 410 delete only the expired endpoint, and transient failures stop after four attempts", async () => {
  const { prisma, push, failures, rows, staff, customers, outputs } = fixture();
  failures.set("admin-a", 404);
  failures.set("customer", 410);
  failures.set("supervisor", 503);
  await push.queueNewRequestPush(prisma, 8, "customer", "customer-a");
  for (let attempt = 0; attempt < 5; attempt++) {
    await push.drainPushQueue();
    for (const row of rows) if (row.nextAttempt) row.nextAttempt = new Date(Date.now() - 10);
  }
  assert.equal(staff.some((row) => row.id === "admin-a"), false);
  assert.equal(staff.some((row) => row.id === "admin-b"), true);
  assert.equal(customers.length, 0);
  assert.equal(outputs.filter(({ id }) => id === "supervisor").length, 4);
  assert.equal(outputs.filter(({ id }) => id === "admin-b").length, 1);
});

test("subscription mutation enforces same origin, account ownership and idempotent save", async () => {
  let userId = 0;
  let stored;
  class Conflict extends Error { code = "P2002"; }
  const route = loadServerModule("app/api/push-subscriptions/route.ts", {
    "@/auth": { auth: async () => ({ user: { id: String(userId), role: "ADMIN" } }) },
    "@/generated/prisma/client": { Prisma: { PrismaClientKnownRequestError: Conflict } },
    "@/lib/rate-limit": { consumeRateLimit: async () => ({ allowed: true }) },
    "@/lib/notifications/push-device": { readPushDevice: async () => "binding" },
    "@/lib/notifications/push": { pushConfigured: () => true },
    "@/lib/push-endpoint": endpoint,
    "@/lib/prisma": { prisma: {
      user: { findFirst: async ({ where }) => ({ id: where.id }) },
      staffPushSubscription: {
        findUnique: async () => stored,
        create: async ({ data }) => { if (stored) throw new Conflict(); stored = { ...data, id: "device" }; },
        deleteMany: async ({ where }) => { if (where.userId === stored?.userId) stored = null; },
      },
    } },
  });
  const curve = createECDH("prime256v1");
  curve.generateKeys();
  const authKey = "A" + randomBytes(16).toString("base64url").slice(1);
  const make = (method, origin = process.env.APP_BASE_URL, key = authKey) => new Request(process.env.APP_BASE_URL + "/api/push-subscriptions", {
    method, headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/example", keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: key } }),
  });
  assert.equal((await route.POST(make("POST", "https://other.example.invalid"))).status, 403);
  assert.equal((await route.POST(make("POST"))).status, 401);
  userId = 1;
  assert.equal((await route.POST(make("POST"))).status, 200);
  assert.equal((await route.POST(make("POST"))).status, 200);
  const differentKey = "a" + authKey.slice(1);
  assert.equal((await route.POST(make("POST", process.env.APP_BASE_URL, differentKey))).status, 409);
  await route.DELETE(make("DELETE", process.env.APP_BASE_URL, differentKey));
  assert.equal(stored.auth, authKey);
  userId = 2;
  assert.equal((await route.POST(make("POST"))).status, 409);
  assert.equal((await (await route.PUT(make("PUT"))).json()).enabled, false);
  await route.DELETE(make("DELETE"));
  assert.equal(stored.userId, 1);
  userId = 1;
  await route.DELETE(make("DELETE"));
  assert.equal(stored, null);
});

test("worker shows and focuses a validated alert, suppresses revoked sessions and rejects external navigation", async () => {
  const handlers = {};
  const displayed = [];
  const opened = [];
  let alert = { title: "New Service Request", body: "Sign in.", url: "/admin/service-requests/7", staff: true };
  const id = randomUUID();
  const matching = { url: "https://jws.example.invalid/admin/service-requests/7", focus: () => opened.push("focused") };
  const cache = new Map();
  runInNewContext(readFileSync("public/sw.js", "utf8"), {
    self: {
      addEventListener: (type, callback) => { handlers[type] = callback; },
      location: new URL("https://jws.example.invalid/sw.js"),
      registration: { showNotification: (title, options) => displayed.push({ title, ...options }) },
      clients: { matchAll: async () => [matching], openWindow: (url) => opened.push(url) },
    },
    fetch: async () => ({ ok: Boolean(alert), json: async () => alert }),
    caches: {
      open: async () => ({ match: async (key) => cache.get(key), put: async (key, value) => cache.set(key, value) }),
      keys: async () => [],
      match: async () => undefined,
    },
    AbortSignal, Response, URL,
  });
  async function dispatch(type, fields) {
    let work;
    handlers[type]({ ...fields, waitUntil: (promise) => { work = promise; } });
    await work;
  }
  await dispatch("push", { data: { json: () => ({ id }) } });
  assert.equal(displayed[0].title, alert.title);
  assert.equal(displayed[0].tag, id);
  await dispatch("push", { data: { json: () => ({ id }) } });
  assert.equal(displayed.length, 1);
  await dispatch("notificationclick", { notification: { close() {}, data: { id, staff: true } } });
  assert.deepEqual(opened, ["focused"]);
  alert = null;
  await dispatch("push", { data: { json: () => ({ id: randomUUID() }) } });
  assert.equal(displayed.length, 1);
  await dispatch("notificationclick", { notification: { close() {}, data: { id, staff: true } } });
  assert.equal(opened[1], "https://jws.example.invalid/employee-access");
  alert = { url: "//other.example.invalid" };
  await dispatch("notificationclick", { notification: { close() {}, data: { id } } });
  assert.equal(opened.length, 2);
});

test("outbox write failures leave request data committable through a savepoint", async () => {
  const { prisma, push } = fixture();
  const commands = [];
  prisma.$executeRaw = async ([command]) => commands.push(command);
  await push.recordPushDeliveries(prisma, async () => { throw Error("simulated outbox write failure"); });
  assert.deepEqual(commands, [
    "SAVEPOINT jws_push_outbox",
    "ROLLBACK TO SAVEPOINT jws_push_outbox",
    "RELEASE SAVEPOINT jws_push_outbox",
  ]);
});

test("submission commits before push dispatch, while independently failing SMS and email transports", async () => {
  const { prisma, push, outputs } = fixture();
  const callbacks = [];
  const transports = new Set();
  let committed = false;
  prisma.$executeRaw = async () => {};
  prisma.serviceRequest = { create: async ({ data }) => ({
    ...data, id: 10, createdAt: new Date(), serviceSelections: data.serviceSelections.create,
  }) };
  prisma.user = { findMany: async () => [
    { id: 1, role: "ADMIN", email: "admin@example.invalid", employeeProfile: { phone: "test-only" } },
  ] };
  prisma.$transaction = async (run) => {
    const result = await run(prisma);
    assert.equal(outputs.length, 0);
    committed = true;
    return result;
  };
  const notifications = loadServerModule("lib/notifications/index.ts", {
    "@/lib/prisma": { prisma },
    "@/lib/employee-phone": {},
    "@/lib/notifications/email": {
      getEmailAppBaseUrl: () => process.env.APP_BASE_URL,
      sendEmailNotification: async () => { transports.add("email"); throw Error("mock SMTP failure"); },
    },
    "@/lib/notifications/sms": {
      getSmsAppBaseUrl: () => process.env.APP_BASE_URL,
      sendSmsNotification: async () => { transports.add("sms"); throw Error("mock SMS failure"); },
    },
    "@/lib/notifications/templates": { serviceRequestEmail: () => ({}) },
  });
  const { submitServiceRequest } = loadServerModule("app/actions/service-request.ts", {
    "next/cache": { revalidatePath() {} },
    "next/server": { after: (callback) => callbacks.push(callback) },
    "@/generated/prisma/client": { Prisma: {} },
    "@/lib/prisma": { prisma },
    "@/lib/notifications": notifications,
    "@/lib/notifications/push": push,
    "@/lib/notifications/push-device": { readPushDevice: async () => "customer-a" },
    "@/lib/request-confirmation-pdf": { createRequestConfirmationPdf: async () => Buffer.from("test") },
    "@/lib/service-options": loadServerModule("lib/service-options.ts"),
    "@/lib/rate-limit": { consumeRateLimit: async () => ({ allowed: true }) },
  });
  const fields = new FormData();
  for (const [name, value] of Object.entries({
    requesterName: "QA only", mobileNumber: "0771234567", area: "QA area", serviceCategory: "JANAZAH", serviceCodes: "JANAZAH_KAFAN",
  })) fields.set(name, value);
  const result = await submitServiceRequest({}, fields);
  assert.ok(committed);
  assert.match(result.requestCode, /^JWS-REQ-/);
  assert.deepEqual(outputs, []);
  assert.equal(callbacks.length, 1);
  await callbacks[0]();
  assert.deepEqual([...transports].sort(), ["email", "sms"]);
  assert.deepEqual(outputs.map(({ id }) => id).sort(), ["admin-a", "admin-b", "supervisor"]);
});

test("unchanged and stale reassignment submissions never create or notify an assignment", async () => {
  let current = { id: 10, employeeId: 1, status: "ASSIGNED" };
  const notifications = [];
  const callbacks = [];
  let nextId = 11;
  const tx = {
    employeeProfile: { findFirst: async ({ where }) => ({ userId: where.id }) },
    taskAssignment: {
      findUnique: async () => current,
      updateMany: async () => ({ count: 1 }),
      create: async ({ data }) => {
        current = { id: nextId++, employeeId: data.employeeId, status: data.status };
        return current;
      },
    },
    serviceRequest: { update: async () => {} },
  };
  const { reassignEmployee } = loadServerModule("app/supervisor/actions.ts", {
    "next/cache": { revalidatePath() {} },
    "next/server": { after: (callback) => callbacks.push(callback) },
    "@/generated/prisma/client": { Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } } },
    "@/lib/prisma": { prisma: { $transaction: (callback) => callback(tx) } },
    "@/lib/permissions": { requireAdminOrSupervisor: async () => ({ user: { id: "99" } }) },
    "@/lib/notifications": { notifyAssignedEmployee: async () => {} },
    "@/lib/notifications/push": {
      drainPushQueue: async () => {},
      recordPushDeliveries: async (_tx, callback) => callback(),
      queueAssignmentPush: async (_tx, id, userId) => notifications.push([id, userId]),
    },
  });
  const reassign = (expected, employeeId) => {
    const fields = new FormData();
    fields.set("employeeId", employeeId);
    return reassignEmployee(5, expected, {}, fields);
  };
  assert.ok((await reassign(10, 1)).error);
  assert.ok((await reassign(10, 2)).success);
  assert.ok((await reassign(10, 2)).error);
  assert.ok((await reassign(11, 3)).success);
  assert.ok((await reassign(10, 2)).error);
  assert.deepEqual(notifications, [[11, 2], [12, 3]]);
  assert.equal(callbacks.length, 2);
});

test("dashboard control retries an unavailable status and preserves Disable after a failed removal", async (t) => {
  const states = [];
  let cursor = 0;
  let previousDependencies = [];
  let cleanup;
  let prompts = 0;
  let unsubscribes = 0;
  let closedNotifications = 0;
  const requests = [];
  const responses = [503, 200, 503, 200];
  const registration = {
    scope: "https://jws.example.invalid/",
    pushManager: { getSubscription: async () => ({
      toJSON: () => ({ endpoint: "test" }),
      unsubscribe: async () => { unsubscribes++; },
    }) },
    getNotifications: async () => [{ close: () => { closedNotifications++; } }],
  };
  const globals = {
    window: { matchMedia: () => ({ matches: false }), PushManager: class {}, Notification: {}, setTimeout, clearTimeout },
    navigator: { userAgent: "", serviceWorker: { getRegistrations: async () => [registration] } },
    location: new URL(registration.scope),
    Notification: { permission: "granted", requestPermission: async () => { prompts++; return "granted"; } },
    fetch: async (_url, options) => {
      requests.push(options.method);
      assert.ok(options.signal instanceof AbortSignal);
      const status = responses.shift();
      return Response.json({ enabled: true }, { status });
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => prior ? Object.defineProperty(globalThis, key, prior) : delete globalThis[key]);
  }
  const { PushNotificationControl } = loadServerModule("components/push-notification-control.tsx", {
    "@/components/public-language": { T: () => null },
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in states)) states[index] = initial;
        return [states[index], (value) => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
      },
      useEffect(effect, dependencies) {
        if (dependencies.every((value, index) => value === previousDependencies[index])) return;
        cleanup?.();
        cleanup = effect();
        previousDependencies = dependencies;
      },
    },
  });
  let vapidPublicKey = "test-key";
  const render = () => { cursor = 0; return PushNotificationControl({ vapidPublicKey }); };
  function find(node, predicate) {
    if (!node || typeof node !== "object") return undefined;
    if (predicate(node)) return node;
    const children = [node.props?.children].flat();
    return children.map((child) => find(child, predicate)).find(Boolean);
  }
  const button = () => find(render(), (node) => node.type === "button");
  const statusText = () => find(render(), (node) => node.props?.role === "status").props.children.props.text;
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  render();
  await settle();
  assert.equal(button().props.children.props.text, "Check Notification Status");
  button().props.onClick();
  render();
  await settle();
  assert.equal(button().props.children.props.text, "Disable Notifications");
  assert.equal(statusText(), "Enabled on this device.");
  await button().props.onClick();
  assert.equal(button().props.children.props.text, "Disable Notifications");
  assert.ok(find(render(), (node) => node.props?.role === "alert"));
  assert.equal(unsubscribes, 0);
  await button().props.onClick();
  assert.equal(button().props.children.props.text, "Enable Notifications");
  assert.equal(statusText(), "Disabled on this device.");
  assert.equal(unsubscribes, 1);
  assert.equal(closedNotifications, 1);
  globals.Notification.permission = "denied";
  vapidPublicKey = "recheck-blocked";
  render();
  await settle();
  assert.equal(statusText(), "Blocked by your browser. Allow notifications for JWS in your browser settings.");
  assert.equal(button().props.disabled, true);
  delete globals.window.PushManager;
  vapidPublicKey = "recheck-unsupported";
  render();
  await settle();
  assert.equal(statusText(), "Unsupported on this browser.");
  assert.equal(button().props.disabled, true);
  assert.equal(prompts, 0);
  assert.deepEqual(requests, ["PUT", "PUT", "DELETE", "DELETE"]);
});

test("anonymous enrollment only returns a subscription ID to the cookie-bound browser", async () => {
  let digest = null;
  let device;
  let issued = 0;
  const route = loadServerModule("app/api/push-subscriptions/route.ts", {
    "@/auth": { auth: async () => { throw Error("Anonymous enrollment must not require staff auth"); } },
    "@/generated/prisma/client": { Prisma: {} },
    "@/lib/rate-limit": { consumeRateLimit: async () => ({ allowed: true }) },
    "@/lib/notifications/push-device": {
      readPushDevice: async () => digest,
      issuePushDevice: async () => { issued++; return "proof-one"; },
    },
    "@/lib/notifications/push": { pushConfigured: () => true },
    "@/lib/push-endpoint": endpoint,
    "@/lib/prisma": { prisma: { customerPushSubscription: {
      findUnique: async () => device,
      create: async ({ data }) => { device = { ...data, id: "customer-device" }; return device; },
      deleteMany: async () => { device = null; },
    } } },
  });
  const curve = createECDH("prime256v1");
  curve.generateKeys();
  const body = JSON.stringify({
    endpoint: "https://fcm.googleapis.com/fcm/send/customer",
    keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  });
  const make = (method) => new Request(process.env.APP_BASE_URL + "/api/push-subscriptions?mode=customer", {
    method, headers: { Origin: process.env.APP_BASE_URL, "Content-Type": "application/json" }, body,
  });
  assert.deepEqual(await (await route.POST(make("POST"))).json(), { enabled: true, id: "customer-device" });
  assert.equal((await route.POST(make("POST"))).status, 409);
  assert.equal(issued, 1);
  assert.deepEqual(await (await route.PUT(make("PUT"))).json(), { enabled: false });
  await route.DELETE(make("DELETE"));
  assert.ok(device);
  digest = "proof-one";
  assert.deepEqual(await (await route.PUT(make("PUT"))).json(), { enabled: true, id: "customer-device" });
  await route.DELETE(make("DELETE"));
  assert.equal(device, null);
});
