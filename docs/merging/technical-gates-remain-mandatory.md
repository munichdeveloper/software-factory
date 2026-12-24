## Technical gates remain mandatory

A positive AI decision is necessary but insufficient. Immediately before merging,
SF re-reads the PR and requires unchanged head/base, current enrollment, resolved
discussions, no changes-requested or required-review state, native `CLEAN` status,
strict effective GitHub PR/status-check rules (only with `merge.protection: github`, see below), and success of every configured and
native required check on the exact head (a required job its workflow skipped on purpose,
for example path-based CI, counts as passed, as on GitHub; missing, pending or neutral
does not). Other pending/failed checks also block, except non-required checks of external apps: the review judges them (see "Checks and review threads before the review").
No truncated/binary/missing source context receives an approval. With `merge.protection: github`
(the default) effective rulesets must enforce strict up-to-date required checks; classic-only protection is currently
insufficient for this verifier. With `merge.protection: factory` no server-side rules are needed: the Factory itself
requires that the head contains the current base (`behindBy` = 0) and that the required checks succeeded.
SF never weakens repository rules or uses bypass flags.

The Merge API receives the exact reviewed head SHA. GitHub enforces the repository
rules that exist at mutation time, including strict-base freshness. Updates use GitHub's
expected-head branch update API, never force pushes or local hooks. A failed step
is noted on the affected pull request; the pass goes on with the next candidate and
handles the failed one last next time. Only HTTP 403 or 429 (rate limit, quota) ends
the pass early. When the review account is exhausted, the pass makes no further review calls.
