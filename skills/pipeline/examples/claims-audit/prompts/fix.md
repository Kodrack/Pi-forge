# STEP: FIX PROPOSAL FOR ONE HIGH-IMPACT ISSUE (PROPOSAL ONLY)

Issue: `{{ITEM}}`, plus `{{RUN_DIR}}/verify/{{ITEM_STEM}}.md` and `{{RUN_DIR}}/impact/{{ITEM_STEM}}.md`.

Do NOT change any code. Write `fix/{{ITEM_STEM}}.md`:
- THE FIX: smallest change that closes it, as a short code sketch with the file:line it goes into
- WHO CALLS THIS CODE: every caller you can find (search the whole repo: other modules, front-ends, other services, message/event handlers). For each: would the fix BREAK it? yes/no + why
- HOW TO TEST THE FIX: one concrete request or unit test idea
