# STEP: IMPACT OF ONE REAL ISSUE

Issue: `{{ITEM}}`, verification: `{{RUN_DIR}}/verify/{{ITEM_STEM}}.md`. Decide HOW BAD it is:
- WHO can trigger it: anonymous outsider / any logged-in user / admin only / another service only
- WHAT they get: other users' or other customers' data, wrong permissions, crash, nothing useful
- HOW EASY: one request / needs a special token / needs inside access

Write `impact/{{ITEM_STEM}}.md` with those three answers (each with file:line evidence) and one sentence summary.
`VERDICT: HIGH` = an outsider or normal user gets data/power they should not have. Everything else `VERDICT: LOW`.
