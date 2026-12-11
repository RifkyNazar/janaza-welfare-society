# JWS Web Push deployment on Ubuntu

Deployment requires explicit approval. The active VPS systemd unit, working directory, Node upstream, database and media paths could not be confirmed from the local workspace. Resolve them on the VPS before copying or changing anything.

## 1. Identify the running deployment

Run on the VPS with the existing operator account. Inspect only the Nginx server names and upstream definitions needed to identify the JWS listener.

```bash
sudo nginx -T 2>/dev/null | grep -E 'server_name|upstream |proxy_pass'
sudo ss -lptn
sudo systemctl list-units --type=service --state=running --no-legend | grep -Ei 'jws|janaza|next|node'
```

Match the Nginx upstream socket or port to its listener PID. Use `sudo systemctl status <listener-pid> --no-pager --lines=0` if the unit name is unclear. Replace the sample values below with the verified unit and upstream. Compare the configured directory and PID working directory. If a wrapper owns the main PID, also check the Nginx listener PID's working directory.

```bash
UNIT='<verified-unit>.service'
UPSTREAM='http://127.0.0.1:<verified-port>'
sudo systemctl show "$UNIT" -p MainPID -p WorkingDirectory -p User -p FragmentPath -p DropInPaths -p EnvironmentFiles
PID="$(sudo systemctl show "$UNIT" -p MainPID --value)"
LIVE="$(sudo readlink -f "/proc/$PID/cwd")"
APP_USER="$(sudo systemctl show "$UNIT" -p User --value)"
git -C "$LIVE" rev-parse HEAD
```

Record the existing release revision, bind address, startup command, application user and environment-file locations privately. Some systemd configurations or process arguments can contain secrets. If the release is not a Git checkout, use its release manifest or deployment records to identify the current artifact.

## 2. Back up production

Use the verified production database name and an operator-owned MariaDB option file, mode `0600`, using an existing backup credential. Confirm which `.env*` files, external EnvironmentFiles and systemd drop-ins the current release uses. Copy them to the private backup directory without printing their contents. Back up the active Nginx configuration if any edits are planned.

```bash
umask 077
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP="/var/backups/jws/push-$STAMP"
sudo install -d -m 0700 "$BACKUP"
DB_NAME='<verified-production-database>'
DB_OPTIONS='<verified-protected-backup-option-file>'
sudo bash -o pipefail -c 'mariadb-dump --defaults-extra-file="$1" --single-transaction --routines --triggers --databases "$2" | gzip -c > "$3/db.sql.gz"' _ "$DB_OPTIONS" "$DB_NAME" "$BACKUP"
sudo gzip -t "$BACKUP/db.sql.gz"
```

Resolve `$LIVE/.data` and back it up as well as any external `JWS_MEDIA_DIRECTORY`, `JWS_ADVERTISEMENT_DIRECTORY` and `JWS_PROFILE_PHOTO_DIRECTORY`. Preserve ownership and permissions. If `.data` is a symlink, archive the resolved target. Use the verified paths for each archive.

```bash
DATA="$(sudo readlink -f "$LIVE/.data")"
sudo tar -C "$DATA" -czf "$BACKUP/default-media.tar.gz" .
sudo tar -tzf "$BACKUP/default-media.tar.gz" >/dev/null
```

Run the media commands only for directories that exist. A new release must share the same resolved media locations as the old release, including the default `.data` root for task photos, donation receipts and vehicle images.

## 3. Stage and migrate

Stage the approved revision in a separate release directory owned by the existing application user. Keep the old release intact. Reuse the current deployment's Node binary, environment-loading mechanism and working-directory permissions. If provisioning the release via a different method, verify that the exact approved commit is present before continuing.

```bash
NEW='<absolute-new-release-directory>'
REV='<approved-full-commit-sha>'
test "$(git -C "$NEW" rev-parse HEAD)" = "$REV"
sudo -u "$APP_USER" ln -s "$DATA" "$NEW/.data" # when .data is absent in the staged release
```

If existing per-release environment files are needed, place private copies in the new release with the same owner and permissions.

| Production setting | Required handling |
| --- | --- |
| `DATABASE_URL`, `AUTH_SECRET`, `EMPLOYEE_PIN_PEPPER` | Reuse the existing database and secrets. Preserve the employee PIN pepper across cutover and rollback. |
| `AUTH_URL`, `APP_BASE_URL` | Use the canonical HTTPS origin `https://www.jwskattankudy.lk`. Push registration uses `APP_BASE_URL` for its origin check. |
| `NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY`, `WEB_PUSH_VAPID_SUBJECT` | Preserve the existing valid pair and subject. Supply the private key to the server only. Recover a missing key from protected storage before considering rotation. Key rotation requires devices to subscribe again. |
| `JWS_PUSH_MAINTENANCE_SECRET` | Use the same random token in the app environment and root-owned curl configuration. Provision at least 32 characters in private storage if missing, for example using `openssl rand -hex 32`. |
| Existing SMTP, TEXT.LK and media configuration | Preserve all current values, including sender IDs, flags and configured storage roots. Keep QA transport flags and fixtures out of production. |

Verify the live VAPID values in a shell that has the service's protected environment loaded. This command prints only a result and performs no network call.

```bash
node - <<'NODE'
const { createECDH } = require('node:crypto')
try {
  const publicKey = process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY?.trim()
  const privateKey = Buffer.from(process.env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim() || '', 'base64url')
  const subject = process.env.WEB_PUSH_VAPID_SUBJECT?.trim()
  const key = createECDH('prime256v1')
  if (!publicKey || privateKey.length !== 32) throw Error()
  key.setPrivateKey(privateKey)
  if (key.getPublicKey().toString('base64url') !== publicKey) throw Error()
  require('web-push').setVapidDetails(subject, publicKey, privateKey.toString('base64url'))
  console.log('VAPID pair and subject validated')
} catch {
  console.error('VAPID verification failed')
  process.exitCode = 1
}
NODE
```

From the staged release, run these as the application or authorized migration operator with the verified release environment loaded. If production supplies the environment only through systemd, run the operations in a temporary oneshot unit with the same EnvironmentFile directives and the new WorkingDirectory. Do not assume systemd's EnvironmentFile syntax can be sourced directly by Bash.

```bash
cd "$NEW"
npm ci --include=dev
npx --no-install prisma generate --config prisma7.config.ts
npm run build
npx --no-install prisma migrate status --config prisma7.config.ts
npx --no-install prisma migrate deploy --config prisma7.config.ts
npx --no-install prisma migrate status --config prisma7.config.ts
```

Review the pre-deployment status before applying migrations. These additive migrations were exercised on MariaDB 10.11.16 with pre-existing synthetic records and verified before and after.

- `20261211090000_add_web_push_delivery` adds `deviceDigest` and its index to `StaffPushSubscription`, and creates `CustomerPushSubscription` and `PushDelivery`.
- `20261211100000_deduplicate_service_submissions` adds nullable unique `submissionDigest` to `ServiceRequest`.
- `20261211110000_add_revocable_staff_sessions` creates `StaffSession`. Admins and Supervisors already signed in at cutover sign in again to receive a revocable session. Employee PIN sessions retain their existing expiration policy.

If other migrations appear pending, compare them with the production release history before proceeding. The database backup is for recovery. There is no routine restore during release or rollback.

## 4. Switch the service and start retries

After approval, create a dedicated systemd drop-in for the verified unit. Set `WorkingDirectory` to `$NEW`. If the existing `ExecStart` uses an absolute release path, reset it with `ExecStart=` then restate the same command with the new path. Preserve the existing user, bind address, port, environment files and hardening. Verify any other service directives that refer to paths in the old release. Keep the drop-in isolated so rollback can remove or revert it without affecting other unit settings.

Add an exact location inside the production Nginx virtual host to keep the timer endpoint private:

```nginx
location = /api/maintenance/push {
    return 404;
}
```

The timer talks directly to the loopback Node upstream. At the proxy boundary, replace client-supplied forwarding headers with trusted values for rate limiting, for example `proxy_set_header X-Forwarded-For $remote_addr;` and `proxy_set_header X-Real-IP $remote_addr;` on a directly internet-facing Nginx. Where a CDN or load balancer fronts Nginx, use its verified client-IP configuration first. Keep HTTPS available for the service worker and push APIs.

```bash
sudo nginx -t
sudo systemctl reload nginx
sudo systemctl daemon-reload
sudo systemctl restart "$UNIT"
sudo systemctl is-active "$UNIT"
sudo readlink -f "/proc/$(sudo systemctl show "$UNIT" -p MainPID --value)/cwd"
sudo install -d -m 0700 /etc/jws
sudo install -m 0644 "$NEW/deploy/jws-push-maintenance.service" /etc/systemd/system/
sudo install -m 0644 "$NEW/deploy/jws-push-maintenance.timer" /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/jws-push-maintenance.service /etc/systemd/system/jws-push-maintenance.timer
```

Create `/etc/jws/push-maintenance.curl` in a private editor, then set owner `root:root` and mode `0600`. Enter the verified loopback upstream and the same maintenance secret already supplied to the application service. Keep the secret out of shell history, process arguments and logs.

```text
url = "http://127.0.0.1:<verified-port>/api/maintenance/push"
request = "POST"
header = "Authorization: Bearer <existing-configured-maintenance-secret>"
```

```bash
sudo chown root:root /etc/jws/push-maintenance.curl
sudo chmod 0600 /etc/jws/push-maintenance.curl
sudo systemctl daemon-reload
sudo systemctl start jws-push-maintenance.service
sudo systemctl enable --now jws-push-maintenance.timer
sudo systemctl list-timers jws-push-maintenance.timer
sudo journalctl -u jws-push-maintenance.service -n 30 --no-pager
```

## 5. Verify before announcing completion

```bash
curl --fail --silent --show-error -I https://www.jwskattankudy.lk/request-service
curl --fail --silent --show-error -I https://www.jwskattankudy.lk/sw.js
curl --fail --silent --show-error -I https://www.jwskattankudy.lk/manifest.webmanifest
curl --silent --output /dev/null --write-out '%{http_code}\n' -X POST https://www.jwskattankudy.lk/api/maintenance/push
curl --silent --output /dev/null --write-out '%{http_code}\n' -X POST "$UPSTREAM/api/maintenance/push"
```

Expect successful HTTPS responses for the public page and assets, HTTP 404 for external maintenance and HTTP 401 for unauthorized loopback maintenance. Confirm the worker responds as JavaScript with revalidation, the manifest has standalone display and the expected icons, and the database migration status is current. Confirm one staff device can upgrade its existing registration while signed into the same account.

Use staging or another isolated HTTPS environment with dedicated accounts for delivery verification. A production request fans out to all approved, opted-in Admin and Supervisor devices.

1. On Android Chrome, open JWS over HTTPS. Enable notifications on the request form and on dedicated staff dashboards, then accept the browser prompt. Verify OS-level notifications for Chrome are permitted.
2. On iPhone with iOS 16.4 or later, open JWS in Safari, tap Share and Add to Home Screen, then launch JWS from that icon. Tap Enable Notifications in the installed app and accept the prompt.
3. On each platform, submit a test request, record the tracking code shown on-site, then assign and reassign the request to test staff accounts. Confirm the customer click opens tracking without query parameters and the employee click opens the existing protected task.
4. Repeat with the page visible, with the tab closed or the app backgrounded, with the device locked, and with another app in use. Check Notification Center or the Android notification shade and verify role-specific notifications. Switch accounts on a shared browser and verify that the former account's alert cannot be opened. Keep a second device signed in to verify isolation.
5. Repeat supported desktop checks in Windows Chrome and Edge and in other browsers used by JWS. Record actual notification display, time, account, platform and click result separately from provider acceptance and server logs. Disable SMS and use dedicated email or mocked email transport during QA.

## 6. Roll back

1. Stop and disable the new timer with `sudo systemctl disable --now jws-push-maintenance.timer`. If its oneshot instance is active, let it finish or stop that unit before switching back.
2. Restore the prior application features while retaining the server-side session revocation fix, if a rollback build with that fix is available. A pre-fix build would accept previously issued staff JWTs with the same `AUTH_SECRET`. If falling back to that build, use an explicitly approved protected Auth.js secret rotation to invalidate those tokens and require sign-in for all roles. Keep the VAPID pair and employee PIN pepper. Restore the verified systemd working directory and media links, run `sudo systemctl daemon-reload` and, after approval, restart the app and confirm the live PID directory and HTTPS routes.
3. Leave the additive tables, columns and application records intact. Take a fresh backup and investigate before attempting any database rollback. Reverting to the old app also restores its previous push payload behavior. If rolling back for a push privacy issue, disable the old release's push delivery through a release-specific environment override while preserving the valid key pair in protected storage.
4. Keep the Nginx maintenance endpoint blocked. Review any still-unexpired queued events before re-enabling the timer on a later release.

iOS installation and permission behavior is documented by [WebKit](https://webkit.org/blog/13878/). Browser push event lifecycle is documented by [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Push_API).
