# Research: Node relay and registration

## Relay placement
- Decision: one `NodeRelay` Durable Object per node id (`getByName(nodeId)`), using the WebSocket Hibernation API (`ctx.acceptWebSocket` with tags `node`/`dev`).
- Rationale: one coordination atom per node; the lock and both sockets live together; idle nodes hibernate so they cost nothing while nobody watches.
- Alternatives: a global relay DO (bottleneck, anti-pattern); direct node-to-developer WebRTC (NAT traversal, TURN costs, more moving parts for a first launch).

## Registry and records
- Decision: D1 tables for accounts, auth tokens, nodes, session records; the DO writes status changes and session start/end to D1.
- Rationale: marketplace and billing need queries across all nodes.
- Alternatives: KV (eventual consistency is wrong for "busy" status); DO-only storage (not listable).

## Passwords and tokens
- Decision: PBKDF2-SHA256 via WebCrypto with a 16-byte salt and the highest iteration count the Workers runtime accepts (verify the current limit when implementing); tokens are 32 random bytes, stored as SHA-256 hashes, sent as `Authorization: Bearer` (GUI, node) and as an HttpOnly cookie for the browser (same origin, so tokens never appear in URLs).
- Rationale: no dependency; Workers support PBKDF2 natively.
- Alternatives: bcrypt/argon2 via WASM (heavier, CPU limits).

## Liveness
- Decision: the node sends a heartbeat every 5 s; a DO alarm marks the node offline 10 s after its socket closes and frees a node 30 s after the developer socket closes.
- Rationale: matches FR-009 with one alarm per DO (alarm handles whichever deadline is next).

## Node identity
- Decision: the node generates a UUID once and stores it with the host token; the server binds the UUID to the owner on first registration and rejects it from another account.
- Rationale: same Mac reappears as the same node (edge case); a stolen id is useless without the owner's token.

## Cost check
- Decision: before launch, fetch live Workers/DO/D1 pricing and measure one real session (video bytes, message count, DO duration) to compute cost per rented hour, per the paid-API rule; relay pricing must fit inside the 60% platform share.
- Measured 2026-12-21, synthetic 120 s session against the deployed Worker (fake node + developer on one PC in Indonesia,
  30 fps x 25 KB frames = top of the real HD stream, input every 500 ms, ping every 1 s): 3,708 node->relay and 358
  developer->relay messages, 3,445/3,444 frames delivered (no loss), 86 MB relayed.
- Per rented hour: ~122k incoming WS messages = ~6.1k billed DO requests (20:1), DO awake ~450 GB-s (128 MB x 3600 s),
  ~720 D1 heartbeat writes. Paid-plan cost after included usage: ~$0.0009 requests + ~$0.0056 duration + ~$0.0007 D1
  = ~$0.007 per rented hour; Worker egress is not billed.
- Free plan ceiling: DO requests (100k/day) allow ~16 rented hours per day account-wide; D1 writes (100k/day) allow
  ~138 node-online hours per day from heartbeats alone. Upgrade to Workers Paid before ~16 rented hours/day.
