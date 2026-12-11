// Run against the loopback QA build started with qa-push-transport.cjs.
import assert from "node:assert/strict";
import { createECDH, createHmac, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import bcrypt from "bcryptjs";
import mariadb from "mariadb";
import { hash } from "@node-rs/argon2";

const origin = "http://localhost:3178";
const database = new URL(process.env.DATABASE_URL);
assert.equal(database.host, "127.0.0.1:33317");
assert.equal(database.pathname, "/jws_push_qa");
const pinPepper = process.env.EMPLOYEE_PIN_PEPPER;
assert.equal(pinPepper, "isolated-local-qa-use-only-pin-pepper-3178");
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.JWS_PLAYWRIGHT_MODULE || "playwright");
const db = await mariadb.createConnection({
  host: database.hostname, port: Number(database.port), database: database.pathname.slice(1),
  user: decodeURIComponent(database.username), password: decodeURIComponent(database.password),
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.JWS_CHROMIUM_EXE, args: ["--disable-background-networking"] });
const tag = randomBytes(4).toString("hex");
const password = "Only for the isolated JWS QA database";
const pin = "643281";

async function createAccount(role, label) {
  const email = `jws-qa-${label}-${tag}@example.invalid`;
  const passwordHash = await bcrypt.hash(password, 4);
  const { insertId } = await db.query("INSERT INTO User (email,passwordHash,role,status,updatedAt) VALUES (?,?,?,'APPROVED',NOW(3))", [email, passwordHash, role]);
  const userId = Number(insertId);
  if (role !== "EMPLOYEE") return { userId, email };
  const phone = "+9477" + String(1000000 + Number.parseInt(randomBytes(4).toString("hex"), 16) % 8999999);
  const profile = await db.query(
    "INSERT INTO EmployeeProfile (userId,employeeCode,fullName,phone,position,updatedAt) VALUES (?,?,?,?,?,NOW(3))",
    [userId, `QA-${label}-${tag}`, `QA ${label}`, phone, "QA employee"],
  );
  const keyedPin = createHmac("sha256", pinPepper).update("pin").update("\0").update(pin).digest("hex");
  const pinHash = await hash(keyedPin, { memoryCost: 19_456, timeCost: 2, parallelism: 1 });
  await db.query("INSERT INTO EmployeePinCredential (userId,phone,pinHash,setupVersion,issuedById) VALUES (?,?,?,1,?)", [userId, phone, pinHash, userId]);
  return { userId, email, phone, profileId: Number(profile.insertId) };
}

async function device(label, permission = "granted") {
  const context = await browser.newContext(process.env.JWS_QA_MOBILE === "1"
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
    : {});
  if (permission === "granted") await context.grantPermissions(["notifications"], { origin });
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const endpoint = `https://fcm.googleapis.com/fcm/send/jws-qa-${tag}-${label}`;
  const data = { endpoint, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  await context.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.addInitScript(({ data, permission }) => {
    if (permission === "unsupported") { delete window.PushManager; return; }
    if (permission === "denied") {
      Notification.requestPermission = async () => "denied";
      return;
    }
    const subscriptions = new WeakMap();
    PushManager.prototype.getSubscription = async function () { return subscriptions.get(this) ?? null; };
    PushManager.prototype.subscribe = async function ({ applicationServerKey }) {
      const subscription = { toJSON: () => data, options: { applicationServerKey: applicationServerKey.buffer },
        unsubscribe: async () => subscriptions.delete(this) };
      subscriptions.set(this, subscription);
      return subscription;
    };
  }, { data, permission });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return { context, page, endpoint, data };
}

async function logoutDuringRequest(device, role) {
  const paths = {
    ADMIN: ["/admin", "/admin/login", "/admin/service-requests"],
    SUPERVISOR: ["/supervisor", "/supervisor-login", "/supervisor/requests"],
    EMPLOYEE: ["/employee", "/employee-access/login", "/employee/my-tasks"],
  };
  const [dashboard, loginPath, protectedPath] = paths[role];
  const sessionTable = role === "EMPLOYEE" ? "EmployeePinSession" : "StaffSession";
  const oldCookies = (await device.context.cookies()).filter(({ name }) => /authjs\.session-token(?:\.\d+)?$/.test(name));
  assert.ok(oldCookies.length > 0, "signed-in browser had a session cookie");
  const countSessions = async () => Number((await db.query(`SELECT COUNT(*) AS total FROM ${sessionTable} WHERE userId=?`, [device.account.userId]))[0].total);
  const before = await countSessions();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let received;
  const inFlight = new Promise((resolve) => { received = resolve; });
  const background = await device.context.newPage();
  await background.goto(origin + "/track-request");
  await background.route(origin + protectedPath, async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const headers = await response.headersArray();
    received({ status: response.status(), writesCookie: headers.some(({ name, value }) =>
      name.toLowerCase() === "set-cookie" && /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?=/.test(value)) });
    await gate;
    await route.fulfill({ response });
  });
  const delayed = background.evaluate((url) => fetch(url).then((response) => response.status), protectedPath);
  try {
    await device.page.goto(origin + dashboard, { waitUntil: "domcontentloaded" });
    const response = await Promise.race([
      inFlight,
      new Promise((_, reject) => AbortSignal.timeout(10_000).addEventListener("abort", () => reject(Error("No protected response reached the logout concurrency gate")))),
    ]);
    assert.equal(response.status, 200);
    await device.page.getByRole("button", { name: "Logout" }).click();
    await device.page.waitForURL(origin + loginPath);
    assert.equal(await countSessions(), before - 1, "logout deletes this server-side session");
    release();
    assert.equal(await delayed, 200);
    assert.equal(response.writesCookie, false, "the already-authorized dashboard response cannot restore the cookie");
    assert.equal((await (await device.context.request.get(origin + "/api/auth/session")).json())?.user, undefined);
    const denied = await device.context.request.get(origin + protectedPath, { maxRedirects: 0 });
    assert.equal(new URL(denied.headers().location, origin).pathname, loginPath);
    const replay = await browser.newContext();
    try {
      await replay.addCookies(oldCookies);
      const stale = await replay.request.get(origin + protectedPath, { maxRedirects: 0 });
      assert.equal(new URL(stale.headers().location, origin).pathname, loginPath);
      assert.equal((await (await replay.request.get(origin + "/api/auth/session")).json())?.user, undefined);
    } finally {
      await replay.close();
    }
    assert.equal((await db.query("SELECT id FROM StaffPushSubscription WHERE endpoint=?", [device.endpoint])).length, 0);
  } finally {
    release();
    await delayed.catch(() => {});
    await background.close();
  }
}

async function login(page, role, account) {
  const path = role === "ADMIN" ? "/admin/login" : role === "SUPERVISOR" ? "/supervisor-login" : "/employee-access/login";
  await page.goto(origin + path);
  if (role === "EMPLOYEE") {
    await page.locator('[name="phone"]').fill(account.phone);
    await page.locator('[name="pin"]').fill(pin);
  } else {
    await page.locator(role === "ADMIN" ? '[name="email"]' : '[name="identifier"]').fill(account.email);
    await page.locator('[name="password"]').fill(password);
  }
  await page.locator('form[data-staff-auth] button:not([type="button"])').click();
  await page.waitForURL(origin + "/" + role.toLowerCase());
}

async function enable(page, customer = false) {
  await page.getByRole("button", { name: "Enable Notifications" }).click();
  await page.getByText(customer ? "Notifications are enabled for this request." : "Enabled on this device.", { exact: true }).waitFor();
}

async function openRequestForm(page) {
  await page.goto(origin + "/request-service");
  await page.getByRole("button", { name: "Janazah Services" }).click();
  await page.getByRole("checkbox").first().check();
}

async function submitRequest(page, replayToken) {
  await page.locator("#requesterName").fill("Synthetic JWS QA");
  await page.locator("#mobileNumber").fill("0771234567");
  await page.locator("#area").fill("Synthetic QA area");
  if (replayToken) await page.locator('[name="submissionToken"]').evaluate((input, token) => { input.value = token; }, replayToken);
  await page.getByRole("button", { name: "Submit Request" }).click();
  try {
    await page.getByRole("heading", { name: "Request Received" }).waitFor();
  } catch (error) {
    const feedback = await page.getByRole("alert").allTextContents();
    throw new Error(`Expected a QA request confirmation. Form feedback: ${feedback.join(" | ")}`, { cause: error });
  }
  return page.getByText(/^JWS-REQ-/).innerText();
}

async function read(device, row, expectedStatus) {
  const response = await device.context.request.get(origin + "/api/push-subscriptions", { headers: { "X-JWS-Push-Id": row.id } });
  assert.equal(response.status(), expectedStatus);
  return response.ok() ? response.json() : null;
}

async function simulateCustomerPush(customer, row) {
  const session = await customer.context.newCDPSession(customer.page);
  try {
    const registration = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Customer worker registration did not reach Chromium CDP")), 5000);
      session.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
        const device = registrations.find(({ scopeURL, isDeleted }) => scopeURL === origin + "/request-service" && !isDeleted);
        if (!device) return;
        clearTimeout(timer);
        resolve(device.registrationId);
      });
    });
    await session.send("ServiceWorker.enable");
    const registrationId = await registration;
    const payload = { origin, registrationId, data: JSON.stringify({ id: row.id }) };
    await session.send("ServiceWorker.deliverPushMessage", payload);
    await customer.page.waitForFunction(async (id) => {
      const worker = await navigator.serviceWorker.getRegistration(location.href);
      return (await worker?.getNotifications({ tag: id }) ?? []).some(({ title }) => title === "Service Request Successful");
    }, row.id);
    const worker = customer.context.serviceWorkers().find((instance) => instance.url() === origin + "/sw.js");
    assert.ok(worker, "registered Chromium worker is inspectable");
    const destination = await worker.evaluate(async (id) => {
      const openWindow = self.clients.openWindow;
      const matchAll = self.clients.matchAll;
      let opened;
      let completion;
      try {
        self.clients.openWindow = async (url) => { opened = url; };
        self.clients.matchAll = async () => [];
        const click = new Event("notificationclick");
        Object.defineProperties(click, {
          notification: { value: { close() {}, data: { id, staff: false } } },
          waitUntil: { value: (work) => { completion = work; } },
        });
        self.dispatchEvent(click);
        await completion;
        return opened;
      } finally {
        self.clients.openWindow = openWindow;
        self.clients.matchAll = matchAll;
      }
    }, row.id);
    assert.equal(destination, origin + "/track-request");
    const tracking = await customer.context.newPage();
    await tracking.goto(destination);
    await tracking.locator('[name="requestCode"]').waitFor();
    await tracking.close();
    await customer.page.evaluate(async (id) => {
      const registration = await navigator.serviceWorker.getRegistration(location.href);
      for (const notification of await registration?.getNotifications({ tag: id }) ?? []) notification.close();
    }, row.id);
    await session.send("ServiceWorker.deliverPushMessage", payload);
    assert.equal(await customer.page.evaluate(async (id) => {
      const worker = await navigator.serviceWorker.getRegistration(location.href);
      return (await worker?.getNotifications({ tag: id }) ?? []).length;
    }, row.id), 0);
  } finally {
    await session.detach();
  }
}

async function settledRows(table, field, id) {
  assert.ok(["ServiceRequest", "TaskAssignment"].includes(table));
  assert.ok(["requestCode", "id"].includes(field));
  const events = table === "ServiceRequest" ? "event <> 'EMPLOYEE_ASSIGNMENT'" : "event = 'EMPLOYEE_ASSIGNMENT'";
  for (let i = 0; i < 50; i++) {
    const rows = await db.query(`SELECT PushDelivery.* FROM PushDelivery JOIN ${table} s ON s.id=PushDelivery.resourceId WHERE s.${field}=? AND ${events}`, [id]);
    if (rows.length && rows.every((row) => row.attempts === 1 && !row.nextAttempt)) return rows;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error("Expected outbox deliveries to settle through the mocked provider");
}

try {
  await db.query("UPDATE User SET status='DISABLED' WHERE email LIKE 'jws-qa-%@example.invalid'");
  const actors = {};
  for (const [label, role] of Object.entries({ admin: "ADMIN", supervisor: "SUPERVISOR", first: "EMPLOYEE", second: "EMPLOYEE" })) {
    const account = await createAccount(role, label);
    actors[label] = { ...await device(label), account };
    await login(actors[label].page, role, account);
    await enable(actors[label].page);
  }
  const extra = await device("admin-extra");
  await login(extra.page, "ADMIN", actors.admin.account);
  await enable(extra.page);
  const register = (device, data) => device.context.request.post(origin + "/api/push-subscriptions", { headers: { Origin: origin }, data });
  assert.equal((await register(extra, extra.data)).status(), 200);
  assert.equal((await register(actors.supervisor, extra.data)).status(), 409);
  assert.equal((await db.query("SELECT id FROM StaffPushSubscription WHERE endpoint=?", [extra.endpoint])).length, 1);
  await extra.page.getByRole("button", { name: "Disable Notifications" }).click();
  await extra.page.getByText("Disabled on this device.", { exact: true }).waitFor();
  assert.equal((await db.query("SELECT id FROM StaffPushSubscription WHERE endpoint=?", [extra.endpoint])).length, 0);
  await enable(extra.page);
  const customer = await device("customer");
  const other = await device("other-customer");
  for (const instance of [customer, other]) {
    await openRequestForm(instance.page);
    await enable(instance.page, true);
  }
  const submissionToken = await customer.page.locator('[name="submissionToken"]').inputValue();
  const code = await submitRequest(customer.page);
  const rows = await settledRows("ServiceRequest", "requestCode", code);
  assert.deepEqual(rows.map(({ event }) => event).sort(), ["ADMIN_REQUEST", "ADMIN_REQUEST", "CUSTOMER_REQUEST", "SUPERVISOR_REQUEST"]);
  const requestId = rows[0].resourceId;
  const customerEvent = rows.find(({ event }) => event === "CUSTOMER_REQUEST");
  assert.equal((await read(customer, customerEvent, 200)).url, "/track-request");
  await read(other, customerEvent, 404);
  await simulateCustomerPush(customer, customerEvent);
  const replayPage = await customer.context.newPage();
  await openRequestForm(replayPage);
  assert.equal(await submitRequest(replayPage, submissionToken), code);
  assert.equal((await settledRows("ServiceRequest", "requestCode", code)).length, rows.length);
  await replayPage.close();
  const supervisorEvent = rows.find(({ event }) => event === "SUPERVISOR_REQUEST");
  assert.equal((await read(actors.supervisor, supervisorEvent, 200)).url, "/supervisor/requests/" + requestId);
  await read(actors.first, supervisorEvent, 404);
  const adminDevice = (await db.query("SELECT id FROM StaffPushSubscription WHERE endpoint=?", [actors.admin.endpoint]))[0];
  const adminEvent = rows.find(({ deviceId }) => deviceId === adminDevice.id);
  assert.equal((await read(actors.admin, adminEvent, 200)).url, "/admin/service-requests/" + requestId);
  await read(extra, adminEvent, 404);
  console.log("PASS: committed request, replayed submission, customer isolation, simulated Chromium worker display and deduplication, Admin multi-device and Supervisor delivery, protected alert ownership");

  for (const [index, label] of ["first", "second"].entries()) {
    const operator = index ? actors.admin : actors.supervisor;
    await operator.page.goto(origin + "/supervisor/requests/" + requestId);
    await operator.page.locator("#employeeId").selectOption(String(actors[label].account.profileId));
    await operator.page.getByRole("button", { name: index ? "Reassign Employee" : "Assign Employee", exact: true }).click();
    await operator.page.getByText(index ? "Task reassigned and prior history retained." : "Employee assigned.", { exact: true }).waitFor();
    const [task] = await db.query("SELECT id FROM TaskAssignment WHERE activeRequestId=?", [requestId]);
    const [event, ...surplus] = await settledRows("TaskAssignment", "id", task.id);
    assert.equal(surplus.length, 0);
    const target = (await read(actors[label], event, 200)).url;
    assert.equal(target, "/employee/my-tasks/" + task.id);
    const taskPage = await actors[label].context.newPage();
    assert.equal((await taskPage.goto(origin + target)).status(), 200);
    assert.equal(taskPage.url(), origin + target);
    await taskPage.close();
    await read(actors[index ? "first" : "second"], event, 404);
    if (!index) actors.first.old = event;
    else await read(actors.first, actors.first.old, 404);
  }
  console.log("PASS: Supervisor assignment and Admin reassignment, employee scoping and retired alert");

  await logoutDuringRequest(actors.admin, "ADMIN");
  await read(actors.admin, adminEvent, 404);
  const switchPage = await actors.admin.context.newPage();
  await actors.admin.page.close();
  await login(switchPage, "SUPERVISOR", actors.supervisor.account);
  await read(actors.admin, adminEvent, 404);
  assert.equal((await db.query("SELECT id FROM StaffPushSubscription WHERE endpoint=?", [extra.endpoint])).length, 1);
  assert.equal((await (await extra.context.request.get(origin + "/api/auth/session")).json()).user.role, "ADMIN");
  await logoutDuringRequest(actors.supervisor, "SUPERVISOR");
  await logoutDuringRequest(actors.first, "EMPLOYEE");
  console.log("PASS: immediate logout on all three roles during an in-flight protected response, server-side revocation, replay denial, multiple devices and account switching");

  const expired = await device("expired");
  await login(expired.page, "ADMIN", actors.admin.account);
  await enable(expired.page);
  for (const permission of ["denied", "unsupported"]) {
    const noPush = await device(permission, permission);
    await openRequestForm(noPush.page);
    if (permission === "denied") {
      await noPush.page.getByRole("button", { name: "Enable Notifications" }).click();
      await noPush.page.getByText("Notification permission was denied.", { exact: false }).waitFor();
    }
    const code = await submitRequest(noPush.page);
    const events = await settledRows("ServiceRequest", "requestCode", code);
    assert.equal(events.some(({ event }) => event === "CUSTOMER_REQUEST"), false);
  }
  assert.equal((await db.query("SELECT id FROM StaffPushSubscription WHERE endpoint=?", [expired.endpoint])).length, 0);
  assert.equal((await db.query("SELECT id FROM StaffPushSubscription WHERE endpoint=?", [extra.endpoint])).length, 1);
  console.log("PASS: mocked HTTP 410 removes only the expired device");
  console.log("PASS: denied and unsupported browsers still submit requests and receive tracking codes");

  const maintenance = origin + "/api/maintenance/push";
  assert.equal((await fetch(maintenance, { method: "POST" })).status, 401);
  const [retryRow] = await db.query(
    "SELECT d.id FROM PushDelivery d JOIN StaffPushSubscription s ON s.id=d.deviceId WHERE d.resourceId=? AND s.endpoint=?",
    [requestId, extra.endpoint],
  );
  // Prisma writes UTC DATETIME values. The direct connector otherwise formats Date in the machine zone.
  const dueAt = new Date(Date.now() - 5_000).toISOString().slice(0, 23).replace("T", " ");
  await db.query("UPDATE PushDelivery SET nextAttempt=? WHERE id=?", [dueAt, retryRow.id]);
  const staleId = "00000000-0000-4000-8000-000000000017";
  await db.query("INSERT INTO PushDelivery (id,event,resourceId,deviceId,expiresAt) VALUES (?,'ADMIN_REQUEST',?,'expired-qa-row',NOW(3) - INTERVAL 8 DAY) ON DUPLICATE KEY UPDATE expiresAt=VALUES(expiresAt)", [staleId, requestId]);
  const status = await fetch(maintenance, { method: "POST", headers: { Authorization: "Bearer isolated-local-qa-use-only-maintenance-secret" } });
  assert.equal(status.status, 204);
  const [retried] = await db.query("SELECT attempts,nextAttempt FROM PushDelivery WHERE id=?", [retryRow.id]);
  assert.equal(retried.attempts, 2);
  assert.equal(retried.nextAttempt, null);
  assert.equal((await db.query("SELECT id FROM PushDelivery WHERE id=?", [staleId])).length, 0);
  console.log("PASS: authenticated maintenance drains due deliveries, rejects unauthenticated calls and prunes expired rows");
} finally {
  await browser.close();
  await db.end();
}
