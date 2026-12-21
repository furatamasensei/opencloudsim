# Data model: Host payouts (0005_payouts.sql)

## payout_methods
| account_id | TEXT PRIMARY KEY REFERENCES accounts(id) |
| kind | TEXT NOT NULL ('bank' \| 'paypal') |
| bank_name, account_number, account_holder | TEXT (bank only; 1–100, 4–40 [0-9 -], 1–100) |
| paypal_email | TEXT (paypal only; email ≤ 254) |
| updated_at | INTEGER NOT NULL |

## payouts
| id | TEXT PRIMARY KEY |
| account_id | TEXT NOT NULL REFERENCES accounts(id) |
| amount_micro | INTEGER NOT NULL (> 0) |
| status | TEXT NOT NULL ('requested' \| 'paid' \| 'rejected') |
| method_json | TEXT NOT NULL (snapshot of payout_methods row) |
| requested_at | INTEGER NOT NULL |
| decided_at | INTEGER |
| reference | TEXT (paid; 1–200) |
| reason | TEXT (rejected; 1–500) |
Indexes: `(account_id, requested_at DESC)`, `(status, requested_at)`, partial unique `ON payouts(account_id) WHERE status = 'requested'`.

## Earnings (computed)
For host H at time T: shares = `node_sessions s JOIN nodes n ON n.id = s.node_id WHERE n.owner_id = H AND s.ended_at IS NOT NULL AND s.host_share_micro > 0`.
pending = Σ shares with `ended_at > T − HOLD`; matured = Σ shares with `ended_at ≤ T − HOLD`;
requested = Σ payouts status requested; paid = Σ payouts status paid; available = matured − requested − paid.
