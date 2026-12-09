## GitHub folder changes by coding runs

There is no configuration key. A coding run may change files under `.github/` except the Factory files the SF Manager
owns; the broker holds them back until a person approves their exact content, then pushes them and merges the
pull request as `critical` (see [merging.md](../merging/README.md), "Held-back GitHub folder changes"). Tasks that name such files
are no longer blocked before the start; tasks naming agent instruction files, `CODEOWNERS`, `.gitmodules` or
`.github/software-factory*.{yml,json}` still are. The GitHub App needs the repository permission
**Workflows: Read and write** for the push after the approval.
