# Data model: 0007_builds.sql

## identities (add columns)
access_token_enc TEXT, refresh_token_enc TEXT, token_expires_at INTEGER (GitHub user tokens; AES-GCM, base64url `iv.ciphertext`).

## builds
| id | TEXT PRIMARY KEY |
| session_id | TEXT NOT NULL REFERENCES node_sessions(id) |
| account_id | TEXT NOT NULL REFERENCES accounts(id) |
| node_id | TEXT NOT NULL |
| source_kind | TEXT NOT NULL ('github' \| 'git' \| 'zip') |
| source | TEXT NOT NULL (owner/repo, https URL without credentials, or zip file name) |
| branch | TEXT |
| scheme | TEXT |
| status | TEXT NOT NULL ('queued','fetching','listing','building','installing','launching','succeeded','failed','cancelled') |
| compiled | INTEGER NOT NULL DEFAULT 0 |
| error_count | INTEGER NOT NULL DEFAULT 0 |
| errors_json | TEXT (first 50 parsed errors: [{file,line,column,message}]) |
| bundle_id | TEXT |
| started_at | INTEGER NOT NULL |
| ended_at | INTEGER |
Index (account_id, started_at DESC), (session_id).

## build_logs
| build_id | TEXT NOT NULL REFERENCES builds(id) |
| seq | INTEGER NOT NULL |
| text | TEXT NOT NULL (≤ 64 KiB) |
PRIMARY KEY (build_id, seq).

## Host workspace
`/Users/Shared/OpenCloudSim/builds/<sessionId>/{src,DerivedData,upload.zip}` owned by `_ocsbuild`, removed on session end.
