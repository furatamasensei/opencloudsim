# HTTP API (cloud Worker)

All bodies JSON. Login and signup also set an `ocs_session` HttpOnly, Secure, SameSite=Strict cookie for the browser; the GUI and node use `Authorization: Bearer`. Errors: `{ "error": "<message>" }` with 4xx.

| Method | Path | Auth | Body | Response |
|---|---|---|---|---|
| POST | /api/auth/signup | none | `{email, password}` (password ≥ 8 chars) | `{token, account:{id,email}}` |
| POST | /api/auth/login | none | `{email, password}` | `{token, account:{id,email}}` |
| POST | /api/auth/logout | bearer | – | `{ok:true}` |
| GET | /api/me | bearer | – | `{account:{id,email}}` |
| GET | /api/nodes/:id | bearer | – | `{id, status, deviceModel, iosVersion}` |
| GET | /api/my/nodes | bearer | – | `[{id, status, deviceModel, iosVersion, lastSeenAt}]` |
