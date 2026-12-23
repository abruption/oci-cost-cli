# Contributing

## Branch workflow

`master` is the single integration and release branch. Create a short-lived
feature, fix, documentation, or chore branch from the latest `master`, then open
a pull request back to `master`. Do not base new work on `develop`.

Keep commits compatible with [Conventional Commits](https://www.conventionalcommits.org/),
because release-please derives release notes and version changes from commit
messages reaching `master`.

## Local checks

Install the locked dependencies and run the same checks used by CI:

```bash
npm ci
npm run lint
npm run check
npm test
```

GitHub Actions runs lint and validates Node.js 22.24.0, 24.24.0, and 26.15.1 on
Linux and Node.js 24.24.0 on Windows. Use a supported patched runtime for local
development (see the README). Pull requests must pass the required CI checks
before merge.

### macOS validation

Run the checks above on the owner-managed Mac mini with Node.js 24.24.0. Use a
separate checkout of the exact PR or release commit. Record the commit SHA,
macOS version, architecture, Node.js version, and check results in the PR or
release verification notes.

## Releases

Merging normal pull requests into `master` lets release-please maintain the
release pull request. Merging that release pull request creates the tag and
GitHub release and publishes the package. Do not run `npm version` manually.

## GitHub Actions permissions

Keep the repository workflow token read-only by default. Enable **Allow GitHub
Actions to create and approve pull requests** for Release Please to manage its
release PR. CI uses read-only contents access. The release job can write contents
and pull requests. Only the publishing job requests an npm OIDC token.
Configure npm trusted publishing for the existing `release-please.yml` workflow and the separate `publish.yml` retry workflow.

Some required check names still contain an earlier Node.js version. The CI
matrix keeps those names in `check_label` until the branch rules can change
together. The `node` value selects the runtime, and each test job
checks the installed version before installing dependencies.

For a manual retry, dispatch the publish workflow from master and supply the
tag of an existing stable GitHub release, for example v1.0.2.
