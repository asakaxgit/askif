---
"askif": minor
"@askif/vercel": minor
"@askif/openai": minor
"@askif/clef": minor
"@askif/jev": minor
---

Backends can return `{ answers, usage }` (or `{ items, usage }` for `decideMany`). askif attaches that `usage` to `ask.if` / `ask.switch` / `ask.score` results. `@askif/vercel`, `@askif/openai`, `@askif/clef`, and `@askif/jev` report tokens (and gateway `cost` for Vercel) when the provider sends them. A plain answer map still works.
