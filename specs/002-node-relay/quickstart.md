# Quickstart: Node relay

1. `cd cloud && bun install && bunx vitest run` (Worker tests).
2. Local relay: `cf dev` in `cloud/`, apply `migrations/0001_init.sql` to the local D1.
3. Sign up a host and a developer: `POST /api/auth/signup`.
4. On a Mac: run the GUI, sign in as the host, press Start; `GET /api/my/nodes` shows it `online-free`.
5. In a browser: sign in as the developer, open `/?node=<id>`; tap and confirm the screen changes; node shows `online-busy`.
6. Open the same node as a second developer: refused as busy.
7. Close the developer tab: 30 s later the node is `online-free`; a `node_sessions` row has `started_at`/`ended_at` in ms.
8. Press Stop on the host while a developer is connected: confirmation appears; on confirm the developer sees the node go offline and the session ends with `host_stopped`.
