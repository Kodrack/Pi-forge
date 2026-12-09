# STEP: SCAN ONE CHUNK

The chunk file `{{ITEM}}` lists the files you must read. READ EACH ONE TO THE END (read long files in parts, by line range). You are not summarising the files: you are HUNTING for the PURPOSE only.

Write `scan/{{ITEM_STEM}}.md`:

```
# {{ITEM_STEM}}

FILES READ:
- <path exactly as in the chunk file>
- ...

## FINDINGS
### <short title in caps>
- WHERE: file:line (and file:line of anything it depends on)
- WHAT: what the code does, in 1-3 sentences
- WHY IT MATTERS FOR THE PURPOSE: 1-2 sentences
- CONFIDENCE: HIGH | MEDIUM | LOW

(or the single line: NOTHING FOUND)

## SIDE NOTES
- [→ <where it points>] <what + file:line>

VERDICT: FOUND | NOTHING
```
