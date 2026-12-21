# Relay protocol

## Node socket: `wss://<host>/relay/node?nodeId=<uuid>` with `Authorization: Bearer <host token>`
Node → relay (text JSON):
- `{type:"hello", deviceModel, iosVersion}` once after connect.
- `{type:"heartbeat"}` every 5 s.
- Any existing server→browser message (`state`, `frame`, `notice`, `input-ack`, `video-config`, `video-meta`, `video-stop`, `video-produced`) is forwarded to the developer unchanged.
Node → relay (binary): video chunks (`0x01` H.264 AU, `0x02` JPEG), forwarded unchanged. Max message 2 MiB.

Relay → node:
- `{type:"renter", connected:true|false}` when a developer joins/leaves (no personal data).
- `{type:"input", event, cid}` validated with `parseSimInput`.
- `{type:"video-fps", fps}`.

## Developer socket: `wss://<host>/relay/dev/<nodeId>`, authenticated by the `ocs_session` HttpOnly cookie (same origin; tokens never go in URLs)
- Refused with close code 4409 "busy" if another developer holds the node, 4404 if offline, 4401 if unauthorized.
- Developer → relay: `{type:"input", event, cid}`, `{type:"video-fps", fps}`, `{type:"ping", t}` (answered by the relay with `{type:"pong", t}` so RTT stays the developer↔edge leg).
- Relay → developer: everything the node forwards, plus `{type:"node-offline"}` before closing when the node disappears.

## Node stdout (GUI ↔ node process), one JSON object per line
`{event:"log", line}`, `{event:"status", status:"connecting"|"online"|"offline"}`, `{event:"renter", connected}`.
The GUI starts the node with the token in the environment (`OCS_TOKEN`), never on the command line.
