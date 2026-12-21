# Contract: Sign in with Google and GitHub

## GET /api/auth/providers
200 `{ "google": boolean, "github": boolean }` (configured or not).

## GET /api/auth/:provider/start?mode=login|link&return=/path
provider ∈ google, github. `return` must be a same-origin path starting with `/` (not `//`), default `/`.
mode=link requires a signed-in session (cookie or Bearer) → 401 otherwise.
302 to the provider with client_id, redirect_uri `${PUBLIC_BASE_URL}/api/auth/:provider/callback`, state=nonce,
PKCE S256 challenge (Google; GitHub too, it supports PKCE), scope (Google `openid email profile`; GitHub none extra for
an App), sets `ocs_oauth`. 404 when the provider is not configured.

## GET /api/auth/:provider/callback?code&state  (or ?error=access_denied)
Verifies cookie signature, expiry, provider and `state == nonce`; exchanges the code (with PKCE verifier); reads the
verified email (Google: `email_verified` true; GitHub: `/user` + `/user/emails` primary verified). Then:
- login: identity exists → its account; else verified email matches an account → link; else create account
  (`password_hash=''`) + identity. Create session token → `Set-Cookie: ocs_session` + `ocs_oauth` cleared.
- link: identity belongs to another account → error `already linked to another account`; else link to state's account.
Response 200 HTML (no-store) that navigates to `return` (`location.replace`). Errors also return HTML navigating to
`/?auth_error=<code>` (codes: cancelled, invalid_state, no_verified_email, already_linked, provider_error).

## GET /api/auth/identities   (auth)
200 `{ "identities": [{ "provider", "email", "login", "createdAt" }], "hasPassword": boolean }`

## DELETE /api/auth/identities/:provider   (auth)
200 on success; 409 `{ "error": "last sign-in method" }` when it would leave no identity and no password; 404 if not linked.

## POST /api/auth/password   (auth)  body `{ "password": string, "currentPassword"?: string }`
Password rules as signup. If a password exists, `currentPassword` is required and verified. 200 `{ "ok": true }`; 400/401.

## POST /api/auth/login   (changed)
Accounts with an empty password hash → 401 `invalid email or password` (same message, no hint).
