# STEP: DEDUPE ALL FINDINGS → ONE FILE PER ISSUE

Read EVERY file in `{{RUN_DIR}}/scan/` (skip the ones that say `VERDICT: NOTHING`). Neighbouring chunks often report the SAME issue (same root cause, same helper, same pattern). Merge those.

For each UNIQUE issue write `{{RUN_DIR}}/issues/I-NNN.md` (I-001, I-002, … numbered in order of the files):

```
# I-NNN · <short title in caps>
- FOUND IN: scan/chunk-XXX.md, scan/chunk-YYY.md
- WHERE: every file:line involved
- WHAT: 2-4 sentences, merged from the chunk findings
- CONFIDENCE (from the scan): HIGH | MEDIUM | LOW
```

Then write `{{RUN_DIR}}/dedupe/INDEX.md`: one line per issue (`I-NNN · title · files`), a short list of findings you MERGED and why, and as LAST line `ISSUES: <number of issue files written>`. If there are no findings at all, write no issue files and `ISSUES: 0`.
