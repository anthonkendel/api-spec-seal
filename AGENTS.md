# Instructions for AI assistants

ApiSpecSeal is a VS Code extension that previews OpenAPI and Swagger specs fully offline,
with Scalar (default), Swagger UI or Redoc. Its users preview **confidential** specs, so
privacy and security come before features. Read `SECURITY.md` and `CONTRIBUTING.md`
(project layout, pull request rules) before larger changes.

## Non-negotiable rules

- **No network access** from the webview or the extension host, unless the user opts in
  (see "Opt-in features" in `SECURITY.md`). No telemetry, analytics, CDNs, remote fonts or
  update checks. The webview CSP keeps `connect-src 'none'` and nonce-only scripts by
  default; never add `unsafe-eval`.
- **Every spec is hostile input.** It must never run code, reach the network, or make the
  extension read files outside the `$ref` policy: `.yaml`/`.yml`/`.json` only, inside the
  workspace, at most 10 MB (`isAllowedRefFileType`, `MAX_REF_FILE_BYTES` in
  `src/specLoader.ts`, `isRefPathAllowed` in `src/analyzer.ts`). `src/refBundler.ts` is the
  only code that reads referenced files; hover and go-to-definition follow the same rules.
- The spec reaches the webview only through `postMessage`, never interpolated into HTML.
  Validate every message coming back from the webview.
- **New runtime dependencies** need a strong reason; they ship to every user. Prefer
  writing a small amount of code. Pin exact versions.
- **Renderer upgrades** (`@scalar/api-reference`, `swagger-ui-dist`, `redoc`) need the
  manual checklist in `SECURITY.md` ("Upgrading bundled renderers"). Passing CI is not
  enough; say in the pull request that the checklist still needs a human.
- Never put real or confidential specs in the repo, tests, issues or commits. The examples
  in `examples/` are original and MIT licensed.

## Commands

```bash
npm ci
npm run build              # extension + webview bundles, renderers copied to dist/
npm run typecheck
npm test                   # unit tests (node:test)
npm run test:integration   # 15 tests in a real VS Code window
npm run package            # .vsix
```

On Linux without a display, run the integration tests under `xvfb-run -a`. On Ubuntu
23.10+, see `CONTRIBUTING.md` for the AppArmor setting Electron needs.

## Code and tests

- Logic without a `vscode` import (`specLoader`, `refBundler`, `rules`, `sourceIndex`,
  `detect`, `html`) is unit-tested in `test/*.test.ts`. Anything needing VS Code goes in
  `test/integration/index.ts`.
- CI runs on Linux and Windows (not macOS: its runners were too often unavailable).
  Tests must not assume `/` path separators (use `path.sep`, or normalise) or `\n` line
  endings: Git checks the examples out with CRLF on Windows. To check locally, convert `examples/` to CRLF, run the tests, then
  `git checkout -- examples`.
- Webview behaviour (rendering, preview → source double-clicks) is only proven by the
  integration tests or by running the extension (`F5`); unit tests can't see it.

## Commits and changelog

- [Conventional Commits](https://www.conventionalcommits.org/), small and focused:
  `feat(outline): …`, `fix(preview): …`, `docs: …`, `ci: …`, `chore(release): X.Y.Z`.
- User-visible changes get a line in `CHANGELOG.md`, written for users (what changed for
  them), not for maintainers.

## Releasing

Releases are cut from `main` by pushing a `vX.Y.Z` tag. Claude Code users can run the
`/release` skill (`.claude/skills/release/SKILL.md`), which follows these steps:

1. Clean working tree, on `main`, up to date with `origin/main`, CI green.
2. `npm run typecheck && npm test && npm run test:integration`.
3. Add `## X.Y.Z (YYYY-MM-DD)` at the top of `CHANGELOG.md` and commit it as
   `docs(changelog): X.Y.Z`.
4. `npm version <patch|minor|major> -m "chore(release): %s"` (bumps `package.json`,
   commits, tags).
5. `git push --follow-tags`.
6. The `Release` workflow (`.github/workflows/release.yml`) builds the `.vsix` and attaches
   it with a checksum and the changelog section to a GitHub Release.
7. A maintainer downloads the `.vsix` and uploads it under **⋯ › Update** at
   https://marketplace.visualstudio.com/manage. Nothing in CI can publish to the
   Marketplace; keep it that way unless the maintainer decides otherwise.

While the version is `0.x`, `package.json` has `"preview": true` (Marketplace "Preview"
badge). Use `minor` for new features and `patch` for fixes.
