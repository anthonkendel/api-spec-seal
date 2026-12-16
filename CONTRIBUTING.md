# Contributing to ApiSpecSeal

Thanks for helping! Bug reports, ideas and pull requests are all welcome.

## Ground rules

ApiSpecSeal exists for people with **confidential API specs**, so a few rules are not
negotiable:

- **No network access** from the preview or the extension host, unless a user opts in
  (see `SECURITY.md`). No telemetry, analytics, CDNs or remote fonts.
- **Untrusted input**: treat every spec as hostile. It must never run code, load files
  outside the rules in `SECURITY.md`, or reach the network.
- **Never paste a confidential spec** into an issue or pull request. Reduce it to a small
  example that shows the problem.

If a change touches any of this, say so in the pull request.

## Development setup

You need Node.js 22 and VS Code 1.100 or later.

```bash
npm install
npm run build              # bundle extension + webview, copy renderers into dist/
npm run typecheck
npm test                   # unit tests
npm run test:integration   # tests inside a real VS Code window
npm run package            # build a .vsix
```

Press `F5` in VS Code to start an Extension Development Host with the extension loaded,
then open a file in `examples/`.

On Ubuntu 23.10+, a VS Code downloaded by the integration tests needs
`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, or run the tests with
`VSCODE_NO_SANDBOX=1`.

## Project layout

| Path | What it does |
|---|---|
| `src/extension.ts` | Activation, commands, diagnostics, status bar |
| `src/detect.ts` | Recognises OpenAPI/Swagger files by content |
| `src/specLoader.ts`, `src/rules.ts` | Parsing and validation (no `vscode` import, unit-tested) |
| `src/schemas/` | Schema validators, generated at build time from the official OpenAPI schemas |
| `src/refBundler.ts` | Inlines multi-file `$ref`s; the only code that reads referenced files |
| `src/analyzer.ts` | Cached analysis per document; the `$ref` file policy |
| `src/sourceIndex.ts` | JSON pointers, outline tree, preview-click mapping (no `vscode` import) |
| `src/navigation.ts`, `src/outline.ts` | `$ref` go-to-definition and hover, Explorer outline |
| `src/preview.ts`, `src/html.ts` | Webview panels and their Content Security Policy |
| `src/webview/main.ts` | Runs inside the webview: mounts Scalar, Swagger UI or Redoc |
| `examples/` | Specs for trying things out; also used by the tests |

## Pull requests

- Keep each pull request focused on one change.
- Add or update tests: unit tests for logic in `src/` that has no `vscode` import,
  integration tests for anything that needs VS Code.
- Run `npm run typecheck && npm test && npm run test:integration` before pushing. CI runs
  the same on Linux and Windows.
- Add a line to the `Unreleased` section of `CHANGELOG.md` for user-visible changes.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages,
  for example `feat(outline): show callbacks` or `fix(preview): keep scroll position`.

### Adding a dependency

Every bundled package ends up in users' editors, so new runtime dependencies need a good
reason. Prefer small, well-maintained packages with a permissive license (MIT, ISC, BSD,
Apache-2.0). The build lists every bundled package with its license in
`dist/THIRD_PARTY_LICENSES.txt`; check that file after adding one.

### Upgrading a renderer

Follow the checklist in `SECURITY.md` ("Upgrading bundled renderers"). CI proves the
renderer still draws, not that it still respects privacy.

## Releasing (maintainers)

1. Add a `## X.Y.Z (date)` section at the top of `CHANGELOG.md` and commit it.
2. `npm version patch -m "chore(release): %s"` (or `minor`): bumps `package.json`,
   commits and tags `vX.Y.Z`.
3. `git push --follow-tags`.

The `Release` workflow then tests and builds the `.vsix` and attaches it, with a SHA-256
checksum and the changelog section, to a GitHub Release for the tag. It fails if the tag
doesn't match `package.json`. Publishing is manual: download the `.vsix` from the release
and upload it under **⋯ › Update** at https://marketplace.visualstudio.com/manage.

## Reporting bugs and security issues

- Bugs and feature requests: [open an issue](https://github.com/anthonkendel/api-spec-seal/issues/new/choose).
- Security vulnerabilities: report them privately, as described in `SECURITY.md`. Please
  don't open a public issue.

By contributing you agree that your contributions are licensed under the MIT license, and
you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
