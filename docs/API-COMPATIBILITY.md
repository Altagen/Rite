# API compatibility

Which Rite clients a Rite server accepts (ADR 0008).

The question only arises when the desktop app opens a **remote** Rite server. A browser
gets its interface from the server itself, and the desktop app on its own vault is one
binary, so neither can be out of step.

- **API** is the contract's version. It changes only when a change breaks existing
  clients; a new feature does not change it, and a client detects whether the server
  offers it.
- **Oldest client** is the oldest desktop release the server still accepts.

When they do not match, the desktop app shows a banner naming the side to update:

| Situation | Banner |
| --- | --- |
| Client older than the server's oldest client, or speaking an older API | Update Rite |
| Server speaking an older API than the client | Update the server; some features will not work |
| Server older but same API | None: missing features are detected one by one |

## Table

One row per server release. `e2e/api-compat-check.mjs` fails the gate when the current
release has no row, or when its row disagrees with `API_VERSION` and `MIN_CLIENT` in
`packages/rite-server/src/lib.rs`.

| Server | API | Oldest client |
| --- | --- | --- |
| 0.3.4 | 1 | 0.1.2 |
| 0.3.3 | 1 | 0.1.2 |
| 0.3.2 | 1 | 0.1.2 |
| 0.3.1 | 1 | 0.1.2 |
| 0.3.0 | 1 | 0.1.2 |
| 0.2.11 | 1 | 0.1.2 |
| 0.2.10 | 1 | 0.1.2 |
| 0.2.9 | 1 | 0.1.2 |
| 0.2.8 | 1 | 0.1.2 |
| 0.2.7 | 1 | 0.1.2 |
| 0.2.6 | 1 | 0.1.2 |
| 0.2.5 | 1 | 0.1.2 |
| 0.2.4 | 1 | 0.1.2 |
| 0.2.3 | 1 | 0.1.2 |
| 0.2.2 | 1 | 0.1.2 |
| 0.2.1 | 1 | 0.1.2 |
| 0.2.0 | 1 | 0.1.2 |
| 0.1.0 – 0.1.2 | — | — |

Before 0.2.0 a server announced no API version: the desktop app shows no banner for it.
