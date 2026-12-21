# Data model: 0006_identities.sql

## identities
| account_id | TEXT NOT NULL REFERENCES accounts(id) |
| provider | TEXT NOT NULL ('google' \| 'github') |
| provider_user_id | TEXT NOT NULL (Google `sub`, GitHub numeric id as text) |
| email | TEXT NOT NULL (verified email from the provider) |
| login | TEXT (GitHub username; null for Google) |
| created_at | INTEGER NOT NULL |
PRIMARY KEY (provider, provider_user_id); UNIQUE (account_id, provider); index on account_id.

## accounts (unchanged schema)
`password_hash = ''` and `password_salt = ''` mean "no password set" (SQLite cannot drop NOT NULL without rebuilding
the table). Password login MUST reject accounts with an empty hash.

## State cookie `ocs_oauth` (not stored in D1)
`base64url(json{ p: provider, n: nonce, v: pkceVerifier, r: returnPath, m: 'login'|'link', a: accountId|null, e: expiresAt })`
+ "." + base64url(HMAC-SHA256(AUTH_STATE_SECRET, payload)). HttpOnly, Secure, SameSite=Lax, Path=/api/auth, Max-Age=600.
The OAuth `state` parameter equals the nonce. Cleared on callback.
