---
name: release
description: Cut a new ApiSpecSeal release - check main, run all tests, write the changelog section, bump the version, tag and push, then wait for the Release workflow and hand over the .vsix for the Marketplace upload. Use when the maintainer asks to release, publish or ship a new version.
argument-hint: "[patch|minor|major]"
disable-model-invocation: true
---

# Release ApiSpecSeal

Bump type: `$ARGUMENTS` (if empty, propose one from the commits: `minor` when there is any
`feat`, otherwise `patch`; ask before using `major`).

Stop and report at the first step that fails. Never force-push, never move or delete an
existing tag, and never publish to the Marketplace or Open VSX yourself.

## 1. Preflight

- `git status --porcelain` is empty, the branch is `main`, and after `git fetch origin`
  it is neither ahead of nor behind `origin/main`.
- Note the last tag: `git describe --tags --abbrev=0`.
- If `gh` is available, check the latest CI run on `main` passed
  (`gh run list --branch main --workflow CI --limit 1`). Otherwise ask the maintainer to
  confirm CI is green.

## 2. Test

Run `npm ci`, then `npm run typecheck`, `npm test` and `npm run test:integration`
(under `xvfb-run -a` on Linux without a display). All must pass.

## 3. Changelog

- List the changes: `git log <last-tag>..HEAD --oneline --no-merges`.
- Compute the new version from `package.json` and the bump type.
- Write a `## X.Y.Z (YYYY-MM-DD)` section at the top of `CHANGELOG.md` (below `# Changelog`),
  using today's date. Describe user-visible changes for users, grouped by what they notice;
  skip `ci`, `test`, `build`, `chore` and internal refactors unless users notice them.
  Keep the style of the existing entries.
- **Show the section to the maintainer and wait for their OK** before going on.
- Commit it: `docs(changelog): X.Y.Z`.

## 4. Version, tag and push

Only after the maintainer approved the changelog:

```bash
npm version <bump> -m "chore(release): %s"   # bumps package.json + lock, commits, tags vX.Y.Z
git push --follow-tags
```

Commit messages end with the repository's usual attribution lines, if any are configured.

## 5. Release workflow

- The tag starts `.github/workflows/release.yml`. If `gh` is available, wait for it
  (`gh run watch`) and get the release URL (`gh release view vX.Y.Z --json url`).
  Otherwise give the maintainer
  `https://github.com/anthonkendel/api-spec-seal/releases/tag/vX.Y.Z` and the Actions tab.
- If the workflow fails, show the failing step's log. Don't retag; fix forward with a new
  patch version, or ask the maintainer.

## 6. Hand over

Tell the maintainer:

1. Download `api-spec-seal-X.Y.Z.vsix` from the release (optionally check it against the
   `.sha256` file).
2. Upload it under **⋯ › Update** at https://marketplace.visualstudio.com/manage.
3. Open VSX, if used: `npx ovsx publish api-spec-seal-X.Y.Z.vsix -p <token>`.
