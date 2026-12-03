# Hand-authored origin labels

Every label in this folder is written by hand from Apple's public history —
which event announced what, which ad campaign, which WWDC role. No pattern
rules decide any label. `scripts/manual-origins.mjs` merges these parts,
expands only the numbered-variant families whose labels were judged identical,
and refuses to write `tracks.json` until every raw string in the catalog has a
hand-written label.
