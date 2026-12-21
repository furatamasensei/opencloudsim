# Tasks: Sign in with Google and GitHub

## Phase 1: Cloud (agent: cloud-oauth)
- [ ] T001 Migration `0006_identities.sql`; secrets/vars in cloudflare.config.ts + Env; test values in vitest config
- [ ] T002 Tests first (mocked provider fetch): start redirects with PKCE+state; callback rejects bad/expired/forged state and replay; Google unverified email refused; GitHub primary verified email; login creates account / reuses identity / links by email; link mode adds identity, refuses identity owned by another account; return path open-redirect guard; HTML navigation response sets ocs_session; login with empty hash refused; identities list; unlink last method 409; set password with/without current
- [ ] T003 `cloud/src/oauth.ts` + routes in index.ts; `handleLogin` empty-hash guard; providers endpoint

## Phase 2: Web (agent: web-oauth)
- [ ] T004 Tests first for `app/stores/account.ts` (providers, identities, unlink, set password, auth_error mapping)
- [ ] T005 RelaySignIn: "Continue with Google" / "Continue with GitHub" buttons (only configured providers) above the email form; show `auth_error` messages
- [ ] T006 `AccountView.vue` at `/?account=1`: linked providers with Connect / Disconnect, set or change password; link from MarketList/MyNodes nav

## Phase 3: Parent
- [ ] T007 Run tests/typecheck; migration; owner registers Google OAuth client and GitHub App, secrets set; deploy; live sign-in with both
