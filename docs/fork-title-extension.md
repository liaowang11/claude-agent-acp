# Fork titles

A client can name a forked session through `_meta` on `session/fork`. The key is optional
and ignored by anything that does not send it. No capability negotiation is required.

```json
{ "_meta": { "sessionTitle": "Why does toggling open the compose buffer?" } }
```

Left alone, the Agent SDK titles every fork `<parent title> (fork)` and writes that into
the same stored field a `/rename` uses.

## `sessionTitle`

A string, used as the fork's title instead of the derived `<parent title> (fork)`.
Whitespace is collapsed and the result capped at 256 characters; a blank or non-string
value is ignored. It is written to the session file at fork time, so it reaches
`session/list`, `session/load` and the CLI's own session list.

Upstream titles every fork after its own first prompt (`SessionTitles`, #1826), and it
treats whatever title the fork was born with, including this one, as a placeholder. So the
supplied title stands until the fork's first prompt, and a generated title replaces it
after that. A `/rename` in between still wins.

## `generateSessionTitle`

No longer read. It used to opt a fork into the title generation that upstream now does
for every fork, so clients that still send it are unaffected.
