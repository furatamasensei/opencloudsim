# Implementation Plan: Sign in with Google and GitHub

**Branch**: `feat/social-login` | **Date**: 2026-12-21 | **Spec**: [spec.md](spec.md)

## Summary

OAuth 2.0 authorization code flow with PKCE for Google (openid email profile) and the GitHub App's user sign-in
(the same GitHub App spec 008 uses for repository access). `GET /api/auth/:provider/start` sets a short-lived signed
state cookie and redirects; `GET /api/auth/:provider/callback` checks state, exchanges the code, reads the verified
email, finds or creates the account (linking by verified email), creates the normal session token, and answers with a
small HTML page that sets nothing itself but navigates to the return path with JavaScript, because the existing
`ocs_session` cookie is `SameSite=Strict` and would not be sent on a redirect chain that started on another site.
Link mode carries the signed-in account id inside the signed state (the Strict session cookie is not sent on the
provider's callback). Accounts created by a provider have `password_hash = ''` (no password); password login refuses
empty hashes; `POST /api/auth/password` sets one.

## Technical Context

Workers + D1 (cloud/), Nuxt 4 + Pinia (app/). No new dependencies (Web Crypto for HMAC, PKCE S256, random).
Secrets: `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_SECRET`, `AUTH_STATE_SECRET`. Text vars: `GOOGLE_CLIENT_ID`,
`GITHUB_CLIENT_ID`, `PUBLIC_BASE_URL` (exists). Provider endpoints are reached through an injectable fetch so tests
mock them. Providers without configured credentials return 404 from start and are hidden in the UI (`GET /api/auth/providers`).

## Constitution Check

Security at the edge (state HMAC + expiry + single use via nonce in cookie, PKCE, verified email only, open-redirect
guard on return paths) · tested with mocked providers · no new deps · existing email accounts untouched. PASS
