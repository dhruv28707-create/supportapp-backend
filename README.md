# SAFESPACE Backend

Backend for **SAFESPACE** — an emotional support chat app with 8 AI personalities, optional spiritual guidance overlays, and Razorpay-powered subscriptions (freemium).

- **Runtime:** Node.js >= 18 (uses native `fetch`), TypeScript (strict)
- **Hosting:** Vercel serverless functions (`api/`) — the same handlers also run as an Express app (`src/index.ts`) for local/self-hosted use
- **AI** uses Qwen 3.8 27B (Groq), then GPT-OSS-20B (Groq), then Nemotron 3.5 Lightning (OpenRouter free endpoint). Set `GROQ_API_KEY` and `OPENROUTER_API_KEY` on the backend. Groq billing depends on your account plan. Both providers enforce usage limits.
  The order is fixed in `src/constants.ts`. Legacy model and provider-order overrides no longer apply. A missing key skips that provider. Once visible text starts, a failed stream ends with an error rather than mixing replies.
- **Auth:** Firebase ID tokens (`Authorization: Bearer <idToken>`)
- **Data:** Firestore (quotas, subscriptions, payments)
- **Payments:** Razorpay orders + checkout verification + webhooks

## Quick start

```bash
npm install
cp .env.example .env    # fill in real values
npm run dev             # Express server on :3000 (ts-node)
```

Other scripts:

| Script | What it does |
|---|---|
| `npm run build` | Compile `src/` → `dist/` |
| `npm run lint` | Lint `src/` with ESLint (includes type-aware rules) |
| `npm run typecheck` | Type-check without emitting (`tsc --noEmit`) |
| `npm run developer:grant -- --email <addr>` | Grant developer/admin access (see below) |
| `npm start` | Run the compiled Express app from `dist/` |

Deploy on Vercel: the functions in `api/` are compiled by Vercel's runtime; set all env vars in Project Settings.

## Architecture note

Every endpoint exists twice by design:

- `api/*.ts` — thin serverless wrappers for Vercel. They share CORS/preflight/method-check/auth boilerplate via `src/apiWrapper.ts`.
- `src/routes/*` — the actual handler logic, shared verbatim by both the Vercel functions and the Express app in `src/index.ts`.

## API reference

Base URL (Vercel): `https://<your-project>.vercel.app`

All responses are JSON. Errors use the shape `{ "error": "<message>" }`.

### GET /api/health

Liveness probe. No auth.

```json
{ "status": "ok", "service": "supportapp-backend" }
```

### POST /api/chat

Chat with an AI persona. **Auth required.**

Request body:

```json
{
  "message": "I've had a rough day",
  "personality": "Mother",
  "religionSubType": "islamic"
}
```

| Field | Rules |
|---|---|
| `message` | Required string, 1–2000 chars. Send recent `messages: [{ role: "user" | "assistant", content }]` with it to preserve conversation context. The backend forwards the newest 16 messages / 12,000 characters at most, and always appends `message` as the current user turn. |
| `personality` | Optional. One of `Father`, `Mother`, `Sister`, `Brother`, `Best Friend`, `Mentor`, `Guide`, `Stranger`. Omitted → defaults to `Father` (a free persona). The legacy shorthand `BestFriend` is coerced server-side. Removed personas (`Friend`, `Husband`, `Wife`, `Boyfriend`, `Girlfriend`, `BF`, `GF`) → **400** `{ code: 'persona_retired' }` with an "update the app" message; anything else invalid → **400** with the list of valid options. `Guide_<religion>` (e.g. `Guide_hindu`) is accepted as an alias for `personality: "Guide"` + `religionSubType` |
| `religionSubType` | Optional. Only used when `personality` is `Guide`. One of `islamic`, `hindu`, `christian`, `buddhist`, `jewish`, `spiritual`, `secular` (`muslim` is accepted as `islamic`). Invalid value → 400. |

**Persona gating is enforced server-side.** Each persona has a minimum plan: **free** = `Father`, `Mother`, `Sister`, `Brother`; **Pro** adds `Best Friend`, `Mentor`; **Ultimate** adds `Guide`, `Stranger`. A locked persona returns **403** `{ code: 'persona_locked', plan, personality, requiredPlan }` and consumes no quota. The frontend's UI locks are cosmetic only.

Success response:

```json
{
  "reply": "Oh beta, that sounds heavy...",
  "personality": "Mother",
  "religionSubType": null,
  "choices": [{ "message": { "role": "assistant", "content": "...same as reply..." } }]
}
```

`reply` and `choices[0].message.content` carry the same text; `choices` exists for legacy clients. Echoed `personality`/`religionSubType` let you confirm which persona answered.

`POST /api/chat/send` is an alias of `POST /api/chat`.

**Streaming:** pass `?stream=1` or send `Accept: text/event-stream` to receive Server-Sent Events: `{ "token": "..." }` chunks, then one `{ "done": true, "reply": ..., "personality": ..., "choices": [...] }`, then `data: [DONE]`. If all providers fail after the stream has started, the error arrives as an `{ "error": ..., "code": "ai_upstream_error" }` event with HTTP 200 (headers are already sent).

Errors:

| Status | Meaning |
|---|---|
| 400 | Missing/invalid message, personality, or religionSubType |
| 403 | Persona not allowed on the user's plan (`code: 'persona_locked'`) |
| 429 | Message quota exhausted → `{ limitReached: true, code: 'quota_exhausted', nextRefreshAt }` (epoch ms) — also used by the abuse rate limiter (30 requests / 5 min / user, fail-open) |
| 503 | AI upstream unavailable (`code: 'ai_key_missing'` or `'ai_upstream_error'`) — quota is never consumed on 503 | |

Quota is consumed **only** after a successful AI reply.

### GET /api/user/plan

Current plan and quota state. **Auth required.**

```json
{
  "plan": "free",
  "messagesRemaining": 17,
  "messagesUsed": 3,
  "messagesTotal": 20,
  "quotaPercent": 0.15,
  "showRefillTimer": false,
  "nextRefreshAt": 1756160000000,
  "refillInMs": 17400000,
  "refreshHours": 5,
  "isLimitReached": false,
  "expiresAt": null,
  "isTrial": false,
  "trialEndsAt": null,
  "trialUsed": false,
  "trialAvailable": true
}
```

`messagesUsed`/`messagesTotal`/`quotaPercent` (0..1) expose the raw quota state. `showRefillTimer` is true only once at least 75% of the quota is used (or the limit is hit), so clients can hide the countdown for fresh accounts.

`isTrial`/`trialEndsAt` describe an active 5-day Ultimate trial; `trialUsed` is permanent (true once the account has ever trialed); `trialAvailable` is the client hint for showing the "Start free trial" CTA (only true for a free account that is still new and has never trialed — the trial endpoint re-checks server-side).

Plan limits (`src/constants.ts`): free 20 msgs / 5h (rolling window) · Pro 100 msgs, refills 3h after usage hits 75% · Ultimate 200 msgs, refills 2h after usage hits 75%. On Pro/Ultimate `nextRefreshAt`/`refillInMs` are `null` until the countdown starts (at the 75th message); `showRefillTimer` is true while it runs.

Premium-redesign fields on `/api/user/plan` and `/api/user/usage`: `trialDaysRemaining`, `subscribedPersonas`, `accessiblePersonas`, `period`, `refillThresholdMessages`, `refillStartedAt`. `trialAvailable` is always `false` now (the trial is automatic).

### GET /api/user/usage

Same plan/quota data as `GET /api/user/plan` (which is kept for older clients), plus `uiHints` telling the app to surface quota only on the Usage screen. **Auth required.** New clients should prefer this endpoint.

### GET /api/app-config

Public (no auth). Powers the in-app "Update the app" popup.

```json
{ "minVersionCode": 0, "latestVersionCode": 0, "storeUrls": { "android": "https://play.google.com/store/apps/details?id=com.supportapp", "ios": null } }
```

Set on Vercel: `APP_MIN_VERSION_CODE` (builds below it are blocked until updated), `APP_LATEST_VERSION_CODE` (builds below it get a dismissible nudge), `APP_STORE_URL_ANDROID` / `APP_STORE_URL_IOS`. Both build numbers default to `0` (no popup). Only raise the minimum once the new build is live on the store.

### GET /api/plans

Public pricing catalog for the post-trial choice cards. No auth.

```json
{
  "currency": "INR",
  "options": [
    { "id": "free", "plan": "free", "tier": null, "label": "Free", "amount": 0, "amountPaise": 0, "period": null, "recommended": false },
    { "id": "pro_monthly", "plan": "pro", "tier": "pro_monthly", "label": "Pro Monthly", "amount": 179, "amountPaise": 17900, "period": "monthly", "recommended": false },
    { "id": "pro_yearly", "plan": "pro", "tier": "pro_yearly", "label": "Pro Yearly", "amount": 699, "amountPaise": 69900, "period": "yearly", "recommended": false },
    { "id": "ultimate_monthly", "plan": "ultimate", "tier": "ultimate_monthly", "label": "Ultimate Monthly", "amount": 199, "amountPaise": 19900, "period": "monthly", "recommended": true },
    { "id": "ultimate_yearly", "plan": "ultimate", "tier": "ultimate_yearly", "label": "Ultimate Yearly", "amount": 799, "amountPaise": 79900, "period": "yearly", "recommended": false }
  ]
}
```

Render each option as a card. Paid cards pass `tier` to `POST /api/payment-order`; the free card needs no request (the account is already on free once the trial ends). Prices come from `TIER_PRICES`, so the shown amount always matches what the server charges. Each option also includes `description`, `highlights`, `messageLimit`, and `refreshHours` for rendering.

### Automatic 7-day trial

Every new account gets 7 days of full Premium (Ultimate limits, all 8 personas) automatically, once ever — no call needed. The backend grants it on the account's first authenticated `GET /api/user/plan`, `GET /api/user/usage` or `POST /api/chat`, using the immutable Firebase creation time (window: `TRIAL_ELIGIBILITY_WINDOW_DAYS`, default 7) and the same `trialGuards` anti-churn ledger as before. After 7 days the account drops to free and the app shows the personality picker.

### GET /api/pricing · POST /api/pricing/quote

Public. `GET /api/pricing` returns each persona's price per plan (`pro`/`ultimate`) and period (`monthly`/`yearly`). `POST /api/pricing/quote` with `{ "personas": ["Father","Guide"], "plan": "pro", "period": "monthly" }` returns the exact total `POST /api/payment-order` will charge. Prices come from the `PERSONA_PRICING_JSON` env var (paise; see `src/config/pricingDefaults.ts` for the shape and the PLACEHOLDER defaults). An invalid table returns 503 instead of guessing.

### POST /api/trial/start (deprecated)

Start the **5-day Ultimate free trial**. **Auth required.** New accounts only; once per account, ever. No payment or Razorpay order is involved.

Eligibility (all server-side): the account's Firebase `metadata.creationTime` must be within `TRIAL_ELIGIBILITY_WINDOW_DAYS` (default 7), the account must never have trialed (`trialUsed`), and it must not already be on a paid plan.

Success:

```json
{
  "success": true,
  "isTrial": true,
  "plan": "ultimate",
  "trialDays": 5,
  "startedAt": "2026-10-03T10:00:00.000Z",
  "trialEndsAt": "2026-10-08T10:00:00.000Z",
  "expiresAt": "2026-10-08T10:00:00.000Z"
}
```

Errors:

| Status | Meaning |
|---|---|
| 403 | `{ code: 'trial_not_eligible' }` — account older than the window |
| 409 | `{ code: 'trial_already_used' }` — this account already trialed |
| 409 | `{ code: 'already_subscribed' }` — account already has a paid plan |

Behavior: during the trial the user gets full Ultimate perks (all 8 personas, 200 msgs / 2h). When the 5 days end, the existing expiry downgrade returns them to `free`; the app then shows the `/api/plans` choice cards (free / pro / ultimate, monthly / yearly). A trial **never blocks `DELETE /api/account`**, and `POST /api/payment-cancel` ends it early (immediate downgrade). Buying an Ultimate tier at any point replaces the trial and keeps `trialUsed` set, so a trial can never be restarted.

**The one-trial guarantee is churn-proof:** the flag is also recorded in a server-only `trialGuards` collection (one doc keyed by uid, one keyed by hashed email) that deliberately survives `DELETE /api/account` — so deleting the account and re-signing up with the same email can never restart the trial. The trial grant writes the guards transactionally, and a refusal backfills them for accounts that predate the ledger. Message quota is likewise a hard cap: consumes within the last 10 messages of the plan limit run transactionally with a fresh in-transaction read, so a concurrent burst cannot overshoot the limit.

### POST /api/payment-order

Create a Razorpay order for a subscription tier. **Auth required.** Rate limited to 10 / 10 min / user.

```json
{ "tier": "pro_monthly" }
```

Tiers & prices: `pro_monthly` ₹179 · `pro_yearly` ₹699 · `ultimate_monthly` ₹199 · `ultimate_yearly` ₹799.

Response:

```json
{ "orderId": "order_xxx", "amount": 17900, "currency": "INR", "keyId": "rzp_test_xxx" }
```

`amount` is in paise; pass it to Razorpay Checkout as-is.

### POST /api/payment-verify

Verify a completed checkout and activate the plan. **Auth required.** Rate limited to 20 / 10 min / user. Idempotent — replaying a verified payment returns `200` with `alreadyVerified: true`.

```json
{
  "razorpay_order_id": "order_xxx",
  "razorpay_payment_id": "pay_xxx",
  "razorpay_signature": "..."
}
```

Response:

```json
{ "success": true, "plan": "pro", "expiresAt": "2026-09-26T00:00:00.000Z", "alreadyVerified": false }
```

Errors: 400 (missing fields, bad signature, not captured, order/amount mismatch), 403 (order belongs to another user), 404 (unknown order), 502 (Razorpay API unreachable).

### POST /api/payment-cancel

Cancel the authenticated user's subscription so the Delete Account flow is unblocked. **Auth required.** No body. Rate limited to 6 / 10 min / user.

This backend's payments are one-time Razorpay orders — there is no Razorpay subscription entity and nothing auto-renews, so cancellation is a server-side state change only.

- **No active subscription** (no doc, already cancelled, free plan, or expired): **200** `{ ok: true, message: "No active subscription found" }` — deliberately not an error, so the call is idempotent.
- **Active subscription**: cancelled **immediately** — `subscriptions/{uid}` gets `status: "cancelled"`, `plan` drops to `free` and `expiresAt` is cleared — and returns **200** `{ ok: true, message: "Subscription cancelled" }`. Paid perks end now; time already paid is forfeited.
- A **cancelled subscription no longer blocks `DELETE /api/account`**. Re-paying later re-grants normally (`status` flips back to `active`).
- If a `razorpaySubscriptionId` is ever present on the record (future recurring plans), the Razorpay cancel API is attempted best-effort first; its failure is logged and never blocks the local cancellation. Razorpay keys (`RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET`) stay server-side and are never exposed.

### POST /api/webhooks/razorpay

Server-to-server webhook. Verifies the HMAC-SHA256 signature over the raw body and grants plans authoritatively. Non-2xx responses trigger Razorpay retries. Processing is idempotent: a webhook and a client verify racing on the same order grant exactly once (atomic transactional status flip), and replays return `alreadyProcessed: true` / `alreadyVerified: true` without re-granting or resetting quota.

### DELETE /api/account

Delete the authenticated user's account server-side. **Auth required** (uid comes from the verified Firebase token — one user can never delete another's data). Rate limited to 3 / hour.

- **409** `{ code: 'active_subscription', expiresAt }` — deletion is blocked while a paid subscription is **active**. The user must cancel first via `POST /api/payment-cancel` (immediate downgrade), let it expire, or contact support per the refund policy; deletion must not silently bypass payment obligations. A cancelled subscription no longer blocks deletion.
- **200** on success: deletes `subscriptions/{uid}`, the `users/{uid}` profile doc, **chat history** (stored by the app in Firestore — layout is auto-discovered, see below), rate-limit counters and pending payment orders; **anonymizes** paid payment rows (financial records are kept, uid redacted); revokes all Firebase refresh tokens (existing ID tokens stop verifying within minutes) and deletes the Firebase Auth account (no-op if the client already called `currentUser.delete()`).
- Chat-history purge: the backend deletes the user's chats from every well-known layout — a top-level collection with a uid field (`chats`, `chatHistory`, `messages`, `conversations` × `uid`/`userId`/`ownerId`/...), one doc per user (`chats/{uid}`, `chatHistory/{uid}`), and subcollections under `users/{uid}`. Set `CHAT_COLLECTIONS` to force specific collections. The response reports how many chat docs were removed (`chatsDeleted`).
- **The app must NOT do its own Firestore cleanup** in the delete flow (no direct doc deletes from the client). Since the security rules were hardened, client writes to `subscriptions` and any unlisted collection are denied and the flow fails with `[firestore/permission-denied]`. The correct client flow is: call `POST /api/payment-cancel` if needed → call `DELETE /api/account` → sign the user out client-side (`auth().signOut()`) and clear local state. Do NOT call `currentUser.delete()` afterwards — the backend has already deleted the Firebase Auth account, so the client SDK has no current user and it throws `[auth/no-current-user]` (harmless, but it makes users think deletion failed). Everything server-side is wiped by the API.

### GET /api/diagnose

Diagnostics — **disabled by default.** Set `ENABLE_DIAGNOSE=true` to enable (do this only temporarily; it reveals which secrets are configured and `?test=1` / `?rzp=1` trigger real paid-provider calls). Disabled → 404.

## Developer account

A developer account is a normal Firebase Auth user granted server-side developer
status. It gets **Ultimate + unlimited chat quota for free** and read-only access
to `/api/developer/*` for inspecting the database and provider-key usage.

Grant (the Firebase Auth user must already exist):

```bash
npm run developer:grant -- --email you@example.com
# or: npm run developer:grant -- --uid <firebase-uid>
# revoke:
npm run developer:grant -- --email you@example.com --revoke
```

The script sets a signed `developer: true` custom claim plus protected Firestore
flags; the client must call `getIdToken(true)` afterwards. For the very first
account you can instead set `DEVELOPER_EMAILS` / `DEVELOPER_UIDS` in the server
env. Clients can never grant themselves developer status — Firestore rules
protect `isDeveloper`/`developer`/`unlimited` and `subscriptions` is server-only.

Developer behaviour:

- `/api/user/plan` and `/api/user/usage` return `plan: "ultimate"`,
  `isDeveloper: true`, `unlimited: true`; chat quota is never consumed.
- Payment and trial requests return **409** `{ code: "developer_account" }`.
- Account deletion returns **403** `{ code: "developer_account" }` (revoke first).
- Normal users are unaffected; developer endpoints return **403**
  `{ code: "developer_only" }` for them.

Read-only endpoints (all require auth + developer status):

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/developer/overview` | Environment, collection counts, plans, provider/key status |
| GET | `/api/developer/users?limit=25&pageToken=` | Firebase Auth users (paginated) |
| GET | `/api/developer/users/:uid` | Auth record, profile, subscription, effective plan, recent payments |
| GET | `/api/developer/collections` | Read-only collection allowlist |
| GET | `/api/developer/collections/:name?limit=25&uid=&cursor=` | Read docs from an allowlisted collection |
| GET | `/api/developer/provider-usage` | OpenRouter key usage/limits, Groq config, Razorpay mode |

See [docs/DEVELOPER_ACCOUNT.md](./docs/DEVELOPER_ACCOUNT.md) for the full setup,
endpoint shapes, and the frontend integration checklist (developer badge, hidden
paywall/trial, admin screens, token refresh, error codes).

## Frontend integration notes

- Chat is **stateless per request**: send one `message` at a time, plus optional recent `messages` history (the backend forwards the newest 16 turns / 12,000 characters and always appends `message` as the current user turn).
- On `429` with `limitReached: true`, show a "limit reached" screen counting down to `nextRefreshAt` (epoch ms).
- Payment flow: `POST /api/payment-order` → open Razorpay Checkout with `orderId`, `amount`, `currency`, `keyId` → on success call `POST /api/payment-verify` with the three checkout fields. Safe to retry verify on network failures.
- Refresh plan/quota from `GET /api/user/plan` after app resume or payment success.
- Account deletion: do NOT delete Firestore docs from the client first (the rules deny it — `[firestore/permission-denied]`). Call `POST /api/payment-cancel` if there is an active subscription, then `DELETE /api/account`, then just `auth().signOut()`. The backend wipes all server-side data, including the Firebase Auth account and chat history — `currentUser.delete()` after the API call throws `[auth/no-current-user]`. If an older build still calls it, catch `auth/no-current-user` / `auth/user-not-found` and treat them as success.
- Free trial: when `GET /api/user/plan` returns `trialAvailable: true`, show a "Start 5 days of Ultimate free" CTA that calls `POST /api/trial/start`. While `isTrial` is true, surface `trialEndsAt` (e.g. "Trial ends in 3 days"). Once `isTrial` flips back to false, fetch `GET /api/plans` and render the free / pro / ultimate **choice cards** (a cancel or trial end takes the user straight there). Treat a 409 `trial_already_used` / `already_subscribed` as "hide the CTA".
- Developer accounts: when `/api/user/plan` or `/api/user/usage` returns `isDeveloper: true`, show a developer badge, hide upgrade/trial/paywall CTAs and quota/refill UI (show "Unlimited"), and expose the read-only developer screens. Treat 409 `developer_account` from payment/trial as "already has full access"; 403 `developer_account` from account deletion means developer status must be revoked server-side first. Full checklist: [docs/DEVELOPER_ACCOUNT.md](./docs/DEVELOPER_ACCOUNT.md).

## Environment variables

See [.env.example](./.env.example) for the annotated full list (Firebase Admin, OpenRouter/Groq keys with optional model overrides, Razorpay keys/webhook secret, `ALLOWED_ORIGINS`, `CHAT_COLLECTIONS`, `ENABLE_DIAGNOSE`, `DEVELOPER_EMAILS`/`DEVELOPER_UIDS`). The example file contains no real secrets; never commit `.env`.

## Security model

- **Secrets** live only in server-side env vars (`.env` locally, Vercel dashboard in production). `.env` is git-ignored; a full-history scan pattern check is recommended after any suspected leak, and any leaked key must be rotated (Razorpay keys in the Razorpay dashboard, Firebase keys in Google Cloud, AI keys with their providers).
- **Auth**: every protected endpoint verifies the Firebase ID token (`Authorization: Bearer <token>`, revocation-checked); `uid` is always derived from the token, never from request data. Missing/invalid → **401**; authenticated but not authorized for the resource → **403**.
- **Plan trust**: plan/quota state lives in the server-only `subscriptions` collection and is granted exclusively through signature-verified payments (checkout verify + webhook, both cross-checked against Razorpay's API). A client-writable `users/{uid}` doc can never grant premium by itself.
- **Profile creation**: the `users/{uid}` create rule requires `tier: 'free'` and rejects any protected field (`plan`, `role`, `isDeveloper`, `premium`, quota/expiry/payment fields). A client that creates the profile without `tier: 'free'` gets `permission-denied`; the backend never creates this doc.
- **Firestore rules** ([firestore.rules](./firestore.rules)): no client-writable developer override; `users/{uid}` protects `tier`/`plan`/`role`/`isDeveloper`/`developer`/`premium`/`unlimited`/quota fields from client mutation; `payments` and `subscriptions` are server-only writes; anything not explicitly matched is denied. Developer status is granted only by the server script or `DEVELOPER_EMAILS`/`DEVELOPER_UIDS`, never by a client. Deploy with `firebase deploy --only firestore:rules`.
- **Trial integrity**: the once-ever free trial is enforced by a durable `trialGuards` ledger (server-only, keyed by uid + hashed email) that survives account deletion, so account-churn farming (trial → cancel → delete → re-signup) cannot reset it. Chat quota is a transactional hard cap near the limit; payments are verified against Razorpay's API and granted transactionally and idempotently.