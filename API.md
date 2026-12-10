# NEXUS GATEWAY — API Documentation (Phase 1)

Base URL: `http://localhost:3000` (local) — the panel is served at `/`.

## Auth

| Caller | Header |
|---|---|
| Web panel / user session | `Authorization: Bearer <session_token>` (from `POST /api/auth/login`) |
| Gateway device (SMS reports) | `X-Device-Token: <device_token>` |
| External app | `X-API-Key: nx_<key>` (per-application key) |

All responses are JSON: `{ "ok": true, ... }` or `{ "ok": false, "error": "<code>" }`.
Errors use HTTP codes: 400 bad input, 401 bad/missing credentials, 403 forbidden,
404 not found / not yours, 409 conflict, 429 rate limited, 503 maintenance mode.

## Health / version

- `GET /health` — `{ status: "ok", version, time, counts }` (no auth).
- `GET /api/version` — version + honest capability flags (provider verification
  `WAITING FOR EXTERNAL SERVICE`, Postgres `IMPLEMENTED BUT NOT CONFIGURED`,
  Android app `NOT YET IMPLEMENTED`).

## Auth

- `POST /api/auth/register` — `{ name, email, phone, password }` (password ≥ 6).
  First account becomes `master_admin`; later accounts are `normal_user`.
  → `{ user }`.
- `POST /api/auth/login` — `{ email, password }` → `{ token, user, session_id }`.
- `POST /api/auth/logout` — session.
- `GET /api/auth/me` — session → `{ user, wallet }`.
- `POST /api/auth/change-password` — session, `{ current_password, new_password }`.
- `GET /api/auth/sessions` — session → own sessions.
- `DELETE /api/auth/sessions/:id` — session → revoke one of your sessions.
- `GET /api/security/2fa` — session → `{ enabled: false, status: "NOT YET IMPLEMENTED" }`.

## Admin (privileged roles only)

- `POST /api/admin/users` — master/super admin. `{ name, email, phone, password, role }`
  (only master_admin can create `master_admin` / `super_admin`).
- `GET /api/admin/users` — admin+ → all users (public fields only).
- `GET /api/admin/audit?limit=100` — admin+ → append-only audit log.
- `GET /api/admin/settings` — master_admin → system settings.
- `PUT /api/admin/settings` — master_admin → `{ auto_approve, payment_expiry_minutes, maintenance_mode, allow_registration }`.
- `POST /api/admin/payments/sweep` — admin+ → expire `PENDING_REVIEW` payments older
  than `payment_expiry_minutes` (default 60). → `{ expired: n }`.

## Analytics

- `GET /api/analytics` — session. Privileged roles see platform totals; normal users
  see only their own data. All numbers computed from stored data — nothing invented.

## Devices (per-device credentials)

- `POST /api/devices` — session, `{ name, phone, model }` → `{ device, device_secret }`
  (secret shown once).
- `GET /api/devices` — session → own devices (privileged roles see all).
- `POST /api/devices/:id/pair` — session, `{ device_secret }` → `{ device_token }`
  (token shown once; each device has its own secret + token).
- `POST /api/devices/:id/heartbeat` — device token or session → marks device online.
- `POST /api/devices/:id/revoke` — owner/admin → token stops working immediately.

## Applications + API keys (one separate key per app)

- `POST /api/apps` — session, `{ name, type }` → `{ app, api_key }` (key shown once).
  Types: `android, website, node, php, flutter, react, firebase, custom`.
- `GET /api/apps` — session → own apps.
- `DELETE /api/apps/:id` — owner/admin → revokes app + all its keys.
- `POST /api/api-keys` — session, `{ app_id, name }` → new key for that app (shown once).
- `GET /api/api-keys` — session → keys by prefix only (full key never shown again).
- `POST /api/api-keys/:id/rotate` — owner/admin → old key dies, new key returned.
- `POST /api/api-keys/:id/revoke` — owner/admin → key stops working.

## SMS (device-authenticated)

- `POST /api/sms/report` — device token (or session for manual entry).
  `{ sms_text, app_id? }` → `{ sms_event, parsed, matched }`.
  `parsed`: `{ provider, amount, trxid, sender_number, type }`.
  Unparseable text → `400 unparseable_sms`. Only bKash/Nagad/Rocket received-money
  SMS parse. Raw SMS text is never stored — only its SHA-256 hash.
- `GET /api/sms/events` — session → own SMS events (privileged: all).

Example bKash SMS:
`You have received Tk 1,000.00 from 01817850826. Ref 123456789. TrxID 9AB3CD4EFG. Fee Tk 0.00. Balance Tk 10,600.00. -bKash`

Example Nagad SMS:
`You have received Tk 500.00 from 01712345678. TrxID: 8X7Y6Z5A. Your Nagad balance is Tk 2,500.00.`

Example Rocket SMS:
`You have received Tk 250.00 from 01987654321. TrxID: 1234567890. Your Rocket balance is Tk 1,250.00.`

## Payments

- `POST /api/payments` — session.
  `{ app_id?, provider, trxid, amount, sender_number, receiver_account }`
  Providers: `bkash` (TrxID 10 alphanumeric), `nagad` (8 alphanumeric),
  `rocket` (10 digits). Invalid format → payment saved as `REJECTED /
  invalid_trxid_format`. Duplicate TrxID → `REJECTED / duplicate_trxid`.
  Otherwise `PENDING_REVIEW`; if a matching SMS was already reported, it is
  matched immediately. Exact SMS match + `auto_approve` on → `SMS_MATCHED` +
  wallet credited once. Amount/sender/receiver mismatch → `PENDING_REVIEW`
  with flags, never credited.
- `GET /api/payments?status=&provider=` — session → own payments (privileged: all).
- `GET /api/payments/:id` — session → payment + diagnostics.
- `GET /api/payments/:id/diagnostics` — session → Bangla + English explanation:
  what happened, why, which module failed, error code, when, what to do,
  can it be retried, does admin review need to be done.
- `POST /api/payments/:id/approve` — admin+ → credits once (idempotent; a second
  approve returns `already_credited: true`, no double credit).
- `POST /api/payments/:id/reject` — admin+, `{ reason }` → `REJECTED`.
- `GET /api/wallet` — session → own wallet.
- `GET /api/wallet/ledger` — session → own ledger (idempotency key
  `provider:TRXID` — one credit ever per TrxID).

## Webhooks (signed delivery)

- `POST /api/webhooks` — session, `{ url, app_id?, events? }` → `{ webhook, webhook_secret }`
  (secret shown once). Events: `payment_matched, payment_verified, test, *`.
- `GET /api/webhooks` — session → webhooks + recent delivery log.
- `POST /api/webhooks/:id/test` — session → sends a real `test` event, waits for the
  attempt, returns the delivery record (`ok`, HTTP status or error).
- `DELETE /api/webhooks/:id` — owner/admin.

Signature: header `X-Nexus-Signature: sha256=<hex>` where hex =
`HMAC-SHA256( SHA256(webhook_secret), raw_request_body )`. The receiver holds the
plain secret (shown once at creation) and can compute `SHA256(secret)` itself.
`X-Nexus-Event` carries the event name. A failed delivery is logged as failed —
never reported as success.

## Instant push to an app backend (v1.2.0)

Panel-registered webhooks live in the ephemeral JSON data file, so a redeploy
wipes them. The env-configured push survives redeploys and is the primary
instant path for a connected app backend (KBD is the first):

- `NEXUS_PUSH_URL` — e.g. `https://kbd-esports-backend.onrender.com/nexus/webhook`.
  When unset, no push is sent and behaviour is exactly as before (webhooks +
  app polling/tick only).
- `NEXUS_PUSH_SECRET` — shared secret with the receiving backend. When set,
  the push carries `X-Nexus-Signature: sha256=<hex>` with the same convention
  as webhooks (`HMAC-SHA256( SHA256(secret), raw_body )`). When unset the push
  is sent unsigned — the receiver MUST re-verify the payment against Nexus
  with its own API key before acting; the push is only a trigger, never a
  credit decision.

Every payment transition fires BOTH channels (registered webhooks + env push)
through one helper, so no event is fired twice on one channel or dropped on
the other. Events pushed: `payment_matched` (SMS matched at SMS time AND at
create time — a create-time match used to fire nothing, so the app only
learned about it at its next tick), `payment_failed` (mismatch flags, bad
TrxID format, duplicate TrxID, manual reject), `payment_verified` (manual
approve). Body: `{ event, app_id, payment: { id, provider, trxid, amount,
status, credited }, sent_at }`. Delivery timeout 5s; failures are logged to
the server console only and never break the request that triggered them. The
app's poll/tick remains the safety net for any missed push. The v1 API
contract is unchanged — this adds no v1 endpoint and no new payment status.

## Automation (WHEN / IF / THEN)

- `POST /api/automation/rules` — session, `{ name, when_event, conditions[], then_action }`.
  `when_event`: `payment_matched, payment_failed, payment_created, sms_received`.
  `conditions`: `[{ field, operator, value }]` — operators `eq, neq, gt, lt, contains`;
  fields `provider, amount, status, trxid, event`.
  `then_action`: `notify, webhook, auto_approve, flag_review`.
- `GET /api/automation/rules` — session → own rules.
- `GET /api/automation/runs` — session → execution log.
- `POST /api/automation/rules/:id/toggle` — owner/admin → enable/disable.
- `DELETE /api/automation/rules/:id` — owner/admin.

## Notifications / Support

- `GET /api/notifications` — session → own notifications (Bangla + English).
- `POST /api/notifications/read-all`, `POST /api/notifications/:id/read` — session.
- `POST /api/support/tickets` — session, `{ subject, message, category?, priority? }`.
- `GET /api/support/tickets` — session → own tickets (privileged: all).
- `POST /api/support/tickets/:id/reply` — owner/admin, `{ message }`.
- `POST /api/support/tickets/:id/close` — owner/admin.

## External API v1 (per-application API key)

Rate limit: 60 requests/minute per key/IP (429 beyond that).

**Versioning rule (v1 is stable):** `/api/v1` never changes a shipped
response shape. New fields may be ADDED to a v1 response (callers must
ignore unknown fields); existing fields are never renamed, removed, or
retyped, and no v1 endpoint ever changes what it returns for the same
input. Breaking changes go into a new version (`/api/v2`) and the old
version keeps working. The version lives in `GET /api/version`.

- `GET /api/v1/payments/:trxid` — `X-API-Key`. Returns only payments of the
  app that owns the key; another app's TrxID → 404. Wrong key → 401.
  Returns `{ id, trxid, provider, amount, status, credited,
  sender_number, receiver_account, flags, error_code, reject_reason }`;
  `flags` carries `amount_mismatch` / `sender_mismatch` /
  `receiver_mismatch` when an SMS was seen but did not match.
  `GET /api/v1/payments/:trxid?payment_id=pay_...` returns one exact
  payment of this app by id (use the id from the create response) —
  needed when the same TrxID was submitted twice and the plain lookup
  would return the other record; an unknown id → 404.
- `POST /api/v1/payments` — `X-API-Key`, `{ provider, trxid, amount,
  sender_number?, receiver_account? }` → `{ payment }`. Same validation as
  the session `POST /api/payments`: unknown provider → 400
  `unknown_provider`, bad amount → 400 `invalid_amount`, bad TrxID format →
  payment saved as `REJECTED / invalid_trxid_format`, duplicate TrxID →
  payment saved as `REJECTED / duplicate_trxid`. Otherwise `PENDING_REVIEW`;
  if a matching SMS was already reported by the key owner's device it is
  matched immediately (exact match + `auto_approve` on → `SMS_MATCHED` and
  the owner's wallet is credited once). The payment belongs to the key
  owner's user and to this app only — another app's key can never see it.
- `POST /api/v1/payments/verify` — `X-API-Key`, `{ trxid, provider? }` →
  `{ verified, status, amount, provider, trxid }`. `verified` is true only when
  the wallet was actually credited. `status` is never `PROVIDER_VERIFIED` in
  Phase 1 — no provider API exists. When the same TrxID has several records
  in this app, verify answers about the credited / non-rejected one — use
  `GET ...?payment_id=` to read the status of one exact payment.
