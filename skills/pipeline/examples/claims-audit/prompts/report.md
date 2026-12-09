# STEP: FINAL REPORT — ONLY FROM THE FILES

Build `REPORT.md` ONLY from the files in `{{RUN_DIR}}` (`list/chunks.json`, `coverage/COVERAGE.md`, `dedupe/INDEX.md`, `issues/`, `verify/`, `impact/`, `fix/`, `note/`, `_side-notes.md`). Never add anything that is not in those files.

Sections, in this order:
1. `# <PURPOSE in caps> · {{TARGET}}` and one plain sentence: the answer in short.
2. `## NUMBERS` — files read (from COVERAGE.md), raw findings, unique issues, REAL vs FALSE, HIGH vs LOW. COUNT THEM FROM THE FILES (`ls`, `grep -l "VERDICT: REAL"`), do not estimate.
3. `## HIGH` — one block per HIGH issue: title, where, who can trigger it, the fix in one line, callers that would break.
4. `## LOW` — one line each.
5. `## REJECTED` — FALSE issues, one line each with the reason.
6. `## SIDE NOTES` — copy `_side-notes.md` grouped by where they point.
