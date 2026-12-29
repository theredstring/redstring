# Redstring accounts API

Redstring (this repository) is open source and has no accounts, billing or
storage code of its own beyond a client. Redstring Cloud is a separate,
private server that implements the API below. Anyone can run their own
server that implements it and point a build at it with `VITE_ACCOUNTS_URL`.
With no `VITE_ACCOUNTS_URL`, every account feature is hidden and the app
behaves exactly as before.

Client code: `src/services/accounts/`. UI: `src/components/settings/AccountSection.jsx`
and `src/components/onboarding/AccountStep.jsx`.

## Sign-in (OAuth for native apps, RFC 8252)

1. The app makes a PKCE verifier and a random `client_state`, keeps them for
   10 minutes in sessionStorage, and opens
   `GET /auth/start?provider=google|github&return_to=<url>&challenge=<S256>&client_state=<state>[&link_ticket=<rst_…>]`
   in the system browser.
   `return_to` must exactly match a URL the server allows:
   web `https://<app origin>/`, desktop and Android `redstring://auth`
   (`redstring-dev://auth` for development builds).
2. The server runs the provider's OAuth (its own state and PKCE, plus an
   HttpOnly cookie that binds the flow to the browser) and redirects to
   `return_to#rs_login=<rsl_…>&rs_state=<client_state>` (or `#rs_error=<code>&rs_state=…`).
   A link flow also carries `&rs_linked=<provider>`.
3. The app checks `rs_state` against what it kept and drops anything else.
4. Sign-in: `POST /auth/exchange {code, verifier, label}` → `{token: "rss_…", expires_at}`.
   Link: `POST /v1/auth/link/complete {code, verifier}` with the existing
   session → the account (`GET /v1/me` shape). A link code is never accepted
   by `/auth/exchange`.

Login codes work once, for 60 seconds. Sessions slide for 30 days, up to
180. The token is kept with the app's secure store (`account-session`).

Error codes in `rs_error` or `{error}`: `cancelled`, `invalid_request`,
`link_expired`, `identity_in_use`, `provider_already_linked`, `link_not_yours`,
`invalid_grant`, `rate_limited`, `provider_error`.

## API (Authorization: Bearer rss_…)

| Call | Result |
|---|---|
| `GET /v1/config` (no auth) | `{providers, billing, plans[{id, name, max_universes, max_bytes, price_label, for_sale}]}` |
| `GET /v1/me` | `{user, identities[{provider, login, email}], plan{…, status, renews_at, has_billing_account}, usage{bytes, universes}, max_upload_bytes}` |
| `DELETE /v1/me {confirm: "delete my account"}` | Cancels billing, deletes every cloud universe and the account |
| `POST /v1/auth/logout`, `/v1/auth/logout-all` | Ends this session, or all of them |
| `POST /v1/auth/link {provider}` | `{ticket}` for a link flow, valid 2 minutes |
| `DELETE /v1/me/identities/:provider` | Unlinks; `409 last_sign_in_method` for the last one |
| `GET /v1/universes` | `{universes[{slug, name, size_bytes, etag, created_at, updated_at}]}` |
| `PUT /v1/universes/:slug` | Raw `.redstring` body. Needs `Content-Length`; optional `If-Match`, `X-Redstring-Name` (URI-encoded) |
| `GET /v1/universes/:slug` | The file, with `ETag` |
| `DELETE /v1/universes/:slug` | Deletes the cloud copy |
| `POST /v1/billing/checkout {plan}` | `{url}` on Stripe Checkout; `409 use_billing_portal` when already subscribed |
| `POST /v1/billing/portal` | `{url}` on the Stripe billing portal |

Slugs: `^[a-z0-9][a-z0-9-]{0,63}$`. Upload errors: `412 changed_elsewhere`,
`403 universe_limit`, `413 storage_limit` / `file_too_large`,
`409 upload_in_progress`, `411 length_required`, `400 length_mismatch`.
After Checkout or the portal the browser comes back to the app with
`?billing=success|cancelled|portal`.

## Trying it locally

With redstring-cloud checked out next to this repo (or `REDSTRING_CLOUD_DIR`
pointing at it) and `npm ci` run in both:

    npm run dev:accounts

starts the test server with fake Google, GitHub and Stripe, starts the app
against it and opens the browser. Ctrl-C stops both.

## Tests

`test/services/accounts/` covers the client alone. `test/e2e/accounts/`
drives the client and the Account page against a running server with test
sign-in providers:

    ACCOUNTS_E2E_URL=http://localhost:8788 npx vitest run test/e2e/accounts
