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
