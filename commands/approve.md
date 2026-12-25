---
description: Let your agent do what veranda held back
argument-hint: <code>
disable-model-invocation: true
---

A hook has already acted on this command; there is nothing to run. Tell the user its outcome in a sentence, then carry
on with what was waiting for it. If no outcome came with this message, nothing was approved: tell the user to run
`veranda approve $ARGUMENTS` in their own terminal.
