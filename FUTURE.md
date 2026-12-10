# NEXUS GATEWAY — FUTURE.md

How to extend Nexus safely. Read this before adding anything.

## Design promises (what every future change must keep)

- **v1 is stable and versioned.** `/api/v1` never changes a shipped
  response shape. New fields may be ADDED (callers ignore unknown
  fields); existing fields are never renamed, removed, or retyped.
  Breaking changes go into `/api/v2`; v1 keeps working. See the
  "Versioning rule" in `API.md`.
- **Per-app isolation.** One app's API key sees only that app's
  payments. Another app's TrxID → 404, never a leak. Every new v1
  endpoint must scope by the key's app exactly like the existing ones.
- **Key hashing.** API keys are stored hashed (SHA-256) and shown once
  at creation. Never store or log a full key, never make keys
  retrievable.
- **Ledger idempotency.** One credit ever per TrxID, keyed
  `provider:TRXID` in `creditWallet()`. Never add a second credit path.
- **Account-scoped matching, unlimited devices.** An SMS reported by
  ANY device of an account matches that account's payments; another
  user's device never matches. There is no device-count limit — do not
  add one.
- **No fake verification.** `verified=true` only when the wallet was
  actually credited. `PROVIDER_VERIFIED` is never returned — no
  provider API exists for personal numbers. SMS is evidence, not
  settlement proof.
- **Panel JS stays ES5.** No `?.`, `??`, or template literals in
  `index.html` — the panel must run on old phone browsers.
- **No secrets in git.** Nothing that looks like a key, token, or
  password is ever committed or printed.

## Safe extension points

### 1. New provider (e.g. Upay)
All provider knowledge lives in **Extension Point 1** in `server.js`
(`TRX` + `validateTrxId()` + `parseSms()`). Add one TRX regex, one SMS
shape in `parseSms()`, the name to the provider allow-lists in both
`POST /api/payments` and `POST /api/v1/payments` (keep them identical),
one row to the panel provider `<select>` in `index.html`, one line to
`API.md`. Matching, flags, credit, webhooks, automation, and v1 are
provider-agnostic and need no change.

### 2. New v1 endpoint
Add it inside the `/api/v1/` block in `route()` (after the existing
verify handler), authenticated by `appByApiKey()` and scoped by
`ak.app.id` like the others. Add it to `API.md` and to the Developer
Portal endpoint list in `index.html`. Never change an existing v1
response shape to make room for it — add a new path instead.

### 3. New webhook event
Events are emitted with `fireWebhook(event, payload)` (see the existing
`payment_matched` / `payment_failed` calls). Add one call at the place
the event happens, one entry in the webhook section of `API.md`, and
one option in the panel's automation rule `WHEN` list if the event
should be usable in rules. Deliveries stay HMAC-signed the same way.
Since v1.2.0 every payment event also goes through
`notifyPaymentEvent()`, which fires the registered webhooks AND the
env-configured app-backend push (`NEXUS_PUSH_URL` / `NEXUS_PUSH_SECRET`)
— add the event there, never a bare `deliverWebhook()` call, or the
push channel will silently miss it. The push is only a trigger: the
receiving backend must re-verify against Nexus with its API key.

### 4. New automation action
Actions live in the automation runner (`doAction` / the rule `THEN`
switch — see `test_admin.js` for the covered set). Add one action
branch, one option in the panel's rule `THEN` list, and one line in
`API.md`. Actions must be idempotent (a rule run twice must not
double-credit, double-notify, or double-send) and must never bypass
the status machine in Extension Point 2.

## What must never change

- v1 response shapes (see above).
- Key hashing + show-once behaviour.
- Ledger idempotency key `provider:TRXID`.
- Per-app isolation on every v1 endpoint.
- Account-scoped SMS matching + no device limit.
- `verified=true` only on a real wallet credit.
- ES5-only panel JavaScript.
- The panel's look contract: dark premium RGB neon (CYAN → PURPLE →
  PINK gradients on headings/borders only, static — no animation),
  AS ANAMUL branding in the header and footer.

## Panel design tokens (keep the look consistent)

- Background `#05060f`, card `#12172e`, borders `#2b3560`, text
  `#e8ecff`, muted `#9aa3c7`.
- Neon gradient: `#22d3ee` (cyan) → `#6366f1` → `#a855f7` →
  `#ec4899` (pink). Titles and stat numbers use it; body text never
  does.
- Primary buttons: cyan → purple → pink gradient. Danger/warn:
  red → orange gradient. Focused inputs: cyan border.
- Status chips: green ok / amber warn / red bad, with a `●` prefix.
