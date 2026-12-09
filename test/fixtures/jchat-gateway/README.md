# jChat gateway fixtures

Each file is a recording of the Hermes gateway socket (`/api/ws`, protocol `hermes-gateway-v1`) on a local box with Hermes v0.23.4. The tests of the jChat relay and of the jChat event store replay them with a fake gateway socket.

Each line is one JSON frame: `{"dir": "out", "f": <frame>}` for a frame that the client sent, and `{"dir": "in", "f": <frame>}` for a frame that the gateway sent. Strings longer than 600 characters are cut and end with a `[trimmed N chars]` note.

| File | What happens |
|---|---|
| `plain.jsonl` | A plain answer. The context of the turn is only in `api_text`, and the saved user row has only the owner text. |
| `tools.jsonl` | A web search, a page read, and a terminal call, then the answer. |
| `failed.jsonl` | A `read_file` call on a missing file, then the answer. |
| `clarify.jsonl` | A `clarify.request` event with two choices, answered with `clarify.respond`. |
| `stop.jsonl` | Ten parallel web searches and `session.interrupt`. The searches in flight finish, and the turn ends with status `interrupted`. |
| `edit.jsonl` | Two turns, `session.transcript`, `session.mutate` operation `rewind` on the first user row, and a new turn. |
| `attach.jsonl` | A PNG attachment from the Hermes image staging folder (`<hermes home>/cache/images`), read with `vision_analyze`. |
| `attach-doc.jsonl` | A PDF saved on the box and named in `api_text`. |
| `resume.jsonl` | `session.resume` and `session.events.since` after a turn. |

The recorder is a test script for a local box only. To record again after a Hermes upgrade, connect to `<hermes home>/gateway.sock` with `resolve-profile` and `session-ticket`, open the socket, and run the same turns.
