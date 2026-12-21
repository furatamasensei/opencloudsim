# Data Model: Node relay and registration (D1)

## accounts
| column | type | rule |
|---|---|---|
| id | TEXT PK | UUID |
| email | TEXT UNIQUE | lowercased, validated |
| password_hash | TEXT | PBKDF2 output, base64 |
| password_salt | TEXT | 16 bytes, base64 |
| created_at | INTEGER | ms epoch |

## auth_tokens
| column | type | rule |
|---|---|---|
| token_hash | TEXT PK | SHA-256 of the bearer token |
| account_id | TEXT FK accounts | |
| created_at | INTEGER | ms |
| expires_at | INTEGER | ms; 90 days |

## nodes
| column | type | rule |
|---|---|---|
| id | TEXT PK | UUID chosen by the node |
| owner_id | TEXT FK accounts | fixed after first registration |
| device_model | TEXT | from the node |
| ios_version | TEXT | from the node |
| status | TEXT | offline / online-free / online-busy |
| last_seen_at | INTEGER | ms |

Transitions: offline → online-free (node socket authenticated) → online-busy (developer accepted) → online-free
(developer gone for 30 s) → offline (node socket gone for 10 s, or host Stop).

## node_sessions
| column | type | rule |
|---|---|---|
| id | TEXT PK | UUID |
| node_id | TEXT FK nodes | |
| developer_id | TEXT FK accounts | |
| started_at | INTEGER | ms, when the developer socket is accepted |
| ended_at | INTEGER NULL | ms, when it closes, the node goes offline, or the host stops |
| end_reason | TEXT NULL | developer_left / node_offline / host_stopped |
