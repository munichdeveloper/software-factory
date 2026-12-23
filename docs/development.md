# Development and releases

`npm run check`, `npm run test:coverage`, `npm run schemas`, `npm run contract`, `npm run bundle`.

Build the pinned Harness separately, set `HARNESS_ENTRYPOINT` to its absolute
`dist/cli.js` path, then run `npm run test:integration`. CI checks out that exact
runtime and runs the real cross-repository protocol test.

## Generated files

CI neither builds nor commits the bundle for you. Ordinary pull requests leave
`bundle/` untouched, so between releases the bundle on `main` may lag behind the
source. A release pull request (version bump) rebuilds it with `npm run bundle`
and checks it in. CI rejects changes to `bundle/` without a version bump, and
with a version bump requires `bundle/factory.cjs` to equal a fresh build. Drift
in `schemas/` or `installation-contract.json` (`npm run schemas`,
`npm run contract`) is always rejected.

## Releases

After CI passes on the default branch, a GitHub release `vX.Y.Z` is published
automatically for the version in `package.json` if it does not exist yet. The SF
Manager offers only published releases that are not prereleases.

This repository is public. Public and private targets can consume its pinned
Action when their Actions policy permits it, without a cross-repository PAT or
private-action sharing setup. Installations pin the full commit SHA of a release:
`git ls-remote https://github.com/munichdeveloper/software-factory refs/tags/vX.Y.Z`
prints it. `runtime.json` records the independently pinned public Harness.
