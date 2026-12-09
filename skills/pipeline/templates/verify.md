# STEP: VERIFY ONE ISSUE — TRY TO DISPROVE IT

Issue: `{{ITEM}}`. Your job is to PROVE IT WRONG if you can. Open every file:line it cites, and look around it: callers, middleware, attributes, base classes, config, gateway rules. Is there a check somewhere else that already blocks it? Is the code even reachable (route registered, called by anyone)?

Write `verify/{{ITEM_STEM}}.md`:
- WHAT I CHECKED: bullet list, each with file:line
- WHAT I FOUND: plain sentences
- If FALSE: the exact file:line that makes it harmless
- If REAL: the shortest path to trigger it (who does what)

Last line `VERDICT: REAL` or `VERDICT: FALSE`.
