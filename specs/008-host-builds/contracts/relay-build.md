# Contract: build messages on the relay

All JSON text frames; the DO drops build messages unless the sender is the session's developer (dev → node) or the
live node (node → dev). One build per session.

## Developer → DO
- `{ type:"build-schemes", source }` — fetch and list schemes. `source` is
  `{ kind:"github", repo:"owner/name", branch? }` | `{ kind:"git", url:"https://…", branch?, token? }` | `{ kind:"zip", uploadId }`.
- `{ type:"build-start", source, scheme }` — DO inserts `builds` (status queued), replies `build-accepted {buildId}`.
- `{ type:"build-cancel", buildId }`
- `{ type:"upload-begin", uploadId, name, size }` (size ≤ 104857600) then binary frames `[4-byte BE seq][≤256 KiB data]`, then `{ type:"upload-end", uploadId, sha256 }`.

## DO → Node (adds what the node may know)
- `{ type:"build-schemes", requestId, sessionId, source }` and `{ type:"build-start", buildId, sessionId, source, scheme }`
  where a github source becomes `{ kind:"git", url:"https://github.com/owner/name.git", branch, token:<1h installation token> }`.
- `{ type:"build-cancel", buildId }`, `{ type:"build-cleanup", sessionId }` (renter left or session ended).
- upload frames forwarded unchanged (binary frames are prefixed by the DO with the session's upload id when needed).

## Node → DO → Developer
- `{ type:"build-schemes-result", requestId, schemes:[string], error? }`
- `{ type:"build-event", buildId, status, compiled?, log?:[string], errors?:[{file,line,column,message}], bundleId?, message? }`
  `log` batches at most every 250 ms and ≤ 200 lines; `status` as in data-model. Terminal statuses: succeeded, failed, cancelled.
- `{ type:"build-unavailable", reason }` when the host has no build account.
The DO updates `builds`/`build_logs` from build-events (dropping secrets: it never stores tokens) and forwards them.

## Node build-runner (internal)
`sudo -n -u _ocsbuild <bin> build-runner <base64 json job>` prints one JSON event per line on stdout. Job:
`{ op:"schemes"|"build", workspace, source(with token for git), scheme?, simulatorUdid, timeoutMs }`. The runner never
writes outside `workspace`; the token is passed through the job and `GIT_ASKPASS`, never on argv to git or in logs.
