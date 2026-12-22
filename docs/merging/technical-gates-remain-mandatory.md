## Technical gates remain mandatory

A positive AI decision is necessary but insufficient. Immediately before merging,
SF re-reads the PR and requires unchanged head/base, current enrollment, resolved
discussions, no changes-requested or required-review state, native `CLEAN` status,
strict effective GitHub PR/status-check rules, and success of every configured and
native required check on the exact head (a required job its workflow skipped on purpose,
for example path-based CI, counts as passed, as on GitHub; missing, pending or neutral
does not). Other pending/failed checks also block, except non-required checks of external apps: the review judges them (see "Checks and review threads before the review").
No truncated/binary/missing source context receives an approval. Effective rulesets
must enforce strict up-to-date required checks; classic-only protection is currently
insufficient for this verifier. SF never weakens repository rules or uses bypass flags.

The Merge API receives the exact reviewed head SHA. GitHub enforces repository
rules at mutation time, including strict-base freshness. Updates use GitHub's
expected-head branch update API, never force pushes or local hooks. Any ambiguity
or provider failure stops mutation for the rest of that run and posts a reason.
