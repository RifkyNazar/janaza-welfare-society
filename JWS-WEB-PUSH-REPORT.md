# JWS Web Push implementation report

## Pre-production verdict

**READY for an approved staged release.** Local verification used MariaDB 10.11.16 and isolated, mocked notification transports. The Ubuntu operator still needs to confirm the active unit and working directory, verify the existing production VAPID pair, and run the staged physical-device checklist before broad rollout. No GitHub push, VPS deployment, production restart or production database operation was performed.

## Logout issue resolved

Auth.js refreshed JWT cookies when reading sessions. Its protected-route wrapper copied those cookies onto responses, so a dashboard response started before logout could finish after logout and restore the cookie. The former Admin and Supervisor JWTs had no server-side session record to revoke. [Auth.js session strategies](https://authjs.dev/concepts/session-strategies)

Protected proxy responses and the Auth.js session endpoint now drop Auth.js session-cookie writes. Each new Admin or Supervisor login creates a 30-day database-backed session with a hashed identifier, while keeping the existing credentials provider and encrypted JWT. Auth.js checks the record, its expiry and current user role and status. Logout deletes that session and revokes the browser's push registration. Employee PIN sessions keep their existing server-side records and expiry policy. At cutover, existing Admin and Supervisor JWTs require reauthentication once. A rollback to the old JWT-only code needs the precautions in the deployment runbook.

Chromium testing held a real, authorized response for each role while submitting logout from another tab, then released it after logout. The response carried no session-cookie write, the session record was deleted, the protected route redirected to login, and a captured pre-logout cookie could no longer authenticate. A separate browser logged in as the same Admin retained its session and subscription. A browser switched to a Supervisor account could not resolve the former Admin's alert.

## Baseline and changes

The active local repository is `janaza-website` on `main`, tracking `origin/main`. Existing local report files and tracked skill-file deletions were present before this work. The push implementation builds on the existing staff dashboard control, Auth.js portal sessions, service worker, Prisma schema, provider endpoint allowlist and `web-push` library. The request form already displayed a tracking code and supported a confirmation PDF. Supervisor and Admin shared the same authorized dispatch action for assignment and reassignment.

The old push path supported staff devices but omitted anonymous customer confirmation. New-request staff alerts included the tracking code and service category. Browser subscription presence was treated as proof the current account had enabled alerts. Delivery was awaited during form handling and lacked durable retries. The local environment supplied a VAPID subject but had no complete key pair. Local QA used ephemeral keys. Production VAPID validity was not verified.

## Trigger and recipient map

| Committed event | Eligible devices | Alert title | Click destination |
| --- | --- | --- | --- |
| Customer creates a request | The customer device that opted in on that form and presents matching server-issued ownership proof | Service Request Successful | `/track-request` |
| Customer creates a request | Registered devices for approved Admin accounts | New Service Request | `/admin/service-requests/<id>` |
| Customer creates a request | Registered devices for approved Supervisor accounts | New Service Request | `/supervisor/requests/<id>` |
| Admin or Supervisor assigns a request | Devices for the approved Employee on the active assignment | New Task Assigned | `/employee/my-tasks/<id>` |
| Admin or Supervisor reassigns a request | Devices for the newly assigned approved Employee. The retired assignment alert stops resolving. | New Task Assigned | `/employee/my-tasks/<new-id>` |

The customer confirmation and staff new-request copy use the requested English text. The employee notification body reads “You have been assigned a new service request. Please sign in to view your task details.” The tracking code remains in the on-site confirmation and the existing customer SMS template. Tracking navigation carries no customer details or secrets.

An additive migration creates `CustomerPushSubscription` and `PushDelivery`, and adds a nullable device ownership digest and index to `StaffPushSubscription`. Customer ownership uses a server-issued random HttpOnly cookie with a hashed device binding. The form supplies an opaque subscription ID, and both values must match. Existing staff rows are retained. A browser can bind its prior subscription by proving the same subscription keys while signed into the owning account. Account switch and logout remove the corresponding bound device registration, and the worker checks current authorization before rendering or opening an alert.

The shared Admin, Supervisor and Employee control distinguishes a failed status check from a disabled device and offers an explicit retry. A failed enable or disable action retains the previous status and allows another attempt. Permission is requested on a click only when the browser still needs a decision. The controls include English and Tamil feedback and installation guidance for iPhone and iPad.

A second additive migration adds a nullable unique submission digest to `ServiceRequest`. Retrying the same form with the same request details returns the existing tracking code and schedules no additional deliveries. A freshly opened form has a new token and can submit a separate request with the same details. Reassignment forms identify the assignment they were opened against, so stale submissions and unchanged assignees create no assignment or alert.

Delivery records are written with the business transactions. A MariaDB savepoint lets a recoverable push-only database write error leave the business mutation committable. Push, SMS and email delivery run after commit. The queue uses a unique event, resource and device key, a compare-and-set lease, up to four attempts for transient errors, a one-hour delivery window and a systemd maintenance timer. Provider HTTP 404 and 410 prune the matching subscription. An opaque delivery ID is the entire encrypted push body. Server-validated alerts contain only generic display copy and an authorized navigation target. Repeated deliveries reuse a browser notification tag and a short local display history. Delivered alerts can resolve a click for up to seven days after the delivery window, subject to ownership and current authorization. SMS configuration and TEXT.LK transport were preserved. SMTP now has DNS, connection, greeting and idle timeouts.

Registration validates the canonical origin, rejects cross-site mutations, rate limits mutations and alert lookup, validates Web Push keys and limits endpoints to known HTTPS push providers. Ownership checks compare provider identifiers and keys exactly, independently of MariaDB text collation. Staff roles and assignment ownership are rechecked on alert resolution. The provider retries and HTTPS service-worker fetches need connectivity when processing an event. An expired or revoked staff session suppresses the account alert even if the browser still has push permission. Some browsers may show their own generic background-update indicator when a push is suppressed. Provider acceptance does not establish handset display.

## Changed files

| Area | Files |
| --- | --- |
| Business triggers and transports | `app/actions/service-request.ts`, `app/supervisor/actions.ts`, `lib/notifications/push.ts`, `lib/notifications/push-device.ts`, `lib/notifications/index.ts`, `lib/notifications/email.ts`, `lib/push-endpoint.ts` |
| APIs and authentication | `app/api/push-subscriptions/route.ts`, `app/api/maintenance/push/route.ts`, `auth.ts`, `proxy.ts`, `lib/employee-session-cookie.ts`, `lib/staff-session.ts`, `types/next-auth.d.ts` |
| Customer and staff controls | `app/(public)/request-service/page.tsx`, the Admin, Supervisor and Employee dashboard pages, `components/service-request-form.tsx`, `components/push-notification-control.tsx`, `components/push-session-cleanup.tsx`, the three login form components, `components/portal-shell.tsx` |
| Worker and installed web app | `app/layout.tsx`, `app/manifest.ts`, `next.config.ts`, `public/sw.js`, three PNG icons under `public/images/jws/` |
| Schema and infrastructure | `prisma/schema.prisma`, the three migrations below, generated Prisma client, `.env.example`, `deploy/jws-push-maintenance.service`, `deploy/jws-push-maintenance.timer` |
| Quality assurance | `tests/web-push.test.mjs`, `tests/employee-pin.test.mjs`, `tests/staff-routing.test.mjs`, `tests/audit-regression.test.mjs`, `tests/public-ui-interactions.test.mjs`, `tests/workflow-regression.test.mjs`, `scripts/qa-web-push-browser.mjs`, `scripts/qa-web-push-workflows.mjs`, `scripts/qa-push-transport.cjs` |

## Database compatibility

MariaDB 10.11.16 accepted the existing 14 migrations and these three additive migrations in order. The test inserted baseline fixtures before applying the new migrations. Before-and-after snapshots matched for users, employee profiles, service requests, assignments, operations, photo references, operational team member photo bytes, and an existing staff push registration. The nullable submission and device digests remained null on their corresponding legacy fixtures. The migrations do not move uploaded media.

1. `20261211090000_add_web_push_delivery`
2. `20261211100000_deduplicate_service_submissions`
3. `20261211110000_add_revocable_staff_sessions`

## Verification

| Check | Result |
| --- | --- |
| Existing and new automated tests | 94 passed. Covered read-only session cookie suppression, recipient selection, concurrent submission replay and delivery claims, four-attempt retry ceiling, HTTP 404/410 cleanup, SMS and email failure isolation, same-origin registration, exact subscription matching, cookie-bound enrollment, dashboard control retries, click routing and recoverable outbox write failure. |
| ESLint, TypeScript and production build | Passed. Build required network access for the existing four Google Fonts. Next.js also reports that it ignores an unrelated package lockfile outside the checkout. |
| Prisma schema and migration | Schema validation and migration status passed on the loopback MariaDB 10.11.16 database. All 17 migrations were applied. Comparing the migrated database with the Prisma schema detected no difference. Git diff whitespace checks passed. |
| Public HTTP regression | Existing smoke suite passed for 12 public routes in both English and Tamil, plus existing image optimization checks. |
| Chrome and Edge UI simulation | Both passed at desktop and mobile viewport widths. Covered opt-in, opt-out, denial, unsupported API, simulated iOS installation guidance, actual worker registration, and absence of automatic permission prompts, polling and reloads. Push subscription APIs were simulated in these tests. |
| Full browser workflow with isolated MariaDB | Passed in desktop Chrome and Edge at an emulated 390 px mobile viewport. Verified request creation and tracking-code replay, Admin and Supervisor alerts, employee assignment and reassignment, duplicate enrollment, anonymous and staff ownership, multiple devices, enable and disable, immediate logout and account switching, and successful requests after denial or in an unsupported browser. Confirmed HTTP 410 removed only the expired device. SMS returned mocked HTTP 402 and the local SMTP fixture returned 421 while mocked push deliveries completed. |
| Service-worker notification display and navigation | Chrome DevTools simulated push into the actual worker and verified notification creation and replay suppression. A synthetic notification click invoked the worker's click handler and selected the existing tracking page. The authorized employee link and same-origin focus and fallback were checked separately. OS-level click and real push-provider delivery remain untested. |
| Maintenance | Checked the shipped service and timer configuration, authenticated the handler, verified rejection without credentials, drained a due retry, and removed an expired queue row. The Ubuntu systemd timer itself was not started from the Windows workspace. The runbook includes the on-host verification commands. |

Browser tests used synthetic users and test VAPID keys. The browser QA scripts accept the Playwright path through `JWS_PLAYWRIGHT_MODULE` and a Chromium executable through `JWS_CHROMIUM_EXE`. The UI script accepts `JWS_QA_BASE_URL`. The full script expects the isolated `jws_push_qa` database at `127.0.0.1:33317` and the Next build at `http://localhost:3178`, started with `node --require ./scripts/qa-push-transport.cjs ./node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3178`. Set `JWS_QA_TRANSPORT_FAILURES=1` with the fake TEXT.LK values and local SMTP host checked by the preload to exercise failures. The preload rejects non-QA database or transport settings. `JWS_QA_MOBILE=1` runs the workflow at a mobile viewport.

## Security review

- Session checks fail closed on missing, expired or revoked session records. Staff account status and role are checked against the current database. Protected employee task links also enforce assignment ownership.
- Subscription changes require the configured same origin, approved staff where applicable, or the matching opaque anonymous device proof. Provider endpoint and Web Push keys must match exactly. Endpoint validation allows HTTPS known-provider hosts only and prevents credentials, nonstandard ports and URL fragments. Push delivery rechecks the allowlist and does not follow provider redirects.
- Browser mutations and alert lookups are rate-limited in the application process. Production Nginx must overwrite untrusted client-IP forwarding headers. These limits are per process, so review shared limits before adding app replicas.
- Push carries a delivery ID only. Alert content and click resolution require current device ownership and authorization, with same-origin navigation. The worker uses a delivery tag and local replay history. The database separately prevents duplicates for the same event and device.
- The queue uses an atomic claim, at most four push attempts for transient failures, a one-hour delivery window and cleanup of provider-rejected endpoints and expired rows. Delivery remains best effort if the provider accepts a message but the worker or OS cannot show it.

## Deployment and remaining validation

Use the [Ubuntu deployment runbook](JWS-WEB-PUSH-DEPLOYMENT.md) for the maintenance secret, preserved VAPID configuration, migration, backups, staged cutover and rollback. The live systemd unit and working directory, VPS environment, Nginx upstream and production keys still need authorized verification. Nothing was pushed or deployed.

Verify real provider and device behavior on Android Chrome, Windows Chrome and Edge, supported desktop browsers, and iOS 16.4+ installed from Add to Home Screen. Exercise foreground, closed tab, background browser, locked screen, another app in use, and the OS notification click. Private browsing, OS background restrictions, notification permissions, connectivity and Focus settings can affect results. Older workers should update before the post-deployment notification smoke test. Use an isolated environment and dedicated accounts so QA does not alert real staff or customers.
