# STEP: COLLECT THE ITEMS — ONE FILE PER ITEM

This step MAKES THE FOR-EACH LIST for the next steps. Get <the things, e.g. every open issue of project {{PROJECT}}> using <tool or source, e.g. an exported issues.csv in the repo, or a read-only CLI; page until the end>.

For EACH item write `{{RUN_DIR}}/items/<ID>.md` (the file name IS the item id, e.g. `ISSUE-123.md`) with ONLY the raw facts the later steps need: <fields>. No opinions here.

Then write `{{RUN_DIR}}/collect/INDEX.md`: one line per item, and as LAST line `ITEMS: <number of item files written>`. Count the files, do not estimate.
