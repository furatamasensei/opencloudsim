# Data Model: Node control GUI

## NodeController (ChangeNotifier)

| Field | Type | Rule |
|-------|------|------|
| running | bool | starts false |
| lines | List<String> | newest last; at most 1000 (oldest dropped) |

State transitions: `stopped --toggle()--> running` (logs "node started", starts 1 s mock timer);
`running --toggle()--> stopped` (cancels timer, logs "node stopped"). `dispose()` cancels the timer.

Each line is prefixed with the local time `HH:mm:ss`.
