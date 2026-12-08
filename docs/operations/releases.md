## Releases

After review, merge and tag the intended commit `v0.1.0` through normal repository
release procedures. Resolve the release tag to its SHA and install both pins at
that SHA. Upgrades require review of workflow/runtime/config changes and both
pin updates, validation and dry run. Merging and release publication are not
performed automatically by this implementation task.

### The committed bundle

`bundle/factory.cjs` is read only at release commits (installations pin the action to a release commit). Ordinary
pull requests therefore do not touch `bundle/`; this keeps parallel pull requests from conflicting in the 3 MB file.
The release pull request bumps the version in `package.json` and rebuilds the bundle (`npm run bundle`). Between
releases `main` may hold an older bundle; nothing runs from `main`, and the runtime image builds its own bundle from
source. `npm run check:bundle -- <base-ref>` fails when `bundle/` changed without a version change, and when the
version changed unless `bundle/factory.cjs` equals a fresh `npm run bundle`.

The validation plan names the bundle as a summarised, check-only generated entry
(`{ "command": "npm run check:bundle:validation", "paths": ["bundle"], "summarize": true }`, see
[configuration](../configuration/README.md)). The AI merge review then sees `bundle/` as a short summary instead of failing on the
3 MB file, so release pull requests pass the AI review without a person, provided the bundle is fresh.
