# Contributing

Thank you for helping improve `dsh-sound`. The canonical user contract is in [README.md](README.md).

## Before you start

- Check the behavior and limitations in [README.md](README.md) before proposing a change.
- For suspected vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of using a public issue.
- Keep changes focused. Do not commit credentials, personal data, generated output, or unrelated formatting changes.

## Development setup

Use Node.js 24 on macOS, Windows, or Linux. The published package has no runtime npm dependencies. Development checks use only the exactly pinned `typescript` and `@types/node`:

```sh
npm ci --ignore-scripts
```

There is no build step. `src/index.js` is the injection entry, `src/plugin.js` registers the listeners and owns the playback lifecycle, `src/listeners.js` maps Host events to cue decisions, `src/logic.js` holds the pure transitions, and `src/playback.js` selects and supervises the platform player.

## Required checks

```sh
npm run check
npm test
```

`npm run check` syntax-checks every source, script, and test file. It runs `tsc --noEmit` with `checkJs` and the strict options from `tsconfig.json` over `src/**/*.js` and `scripts/**/*.mjs`, and reports source and documentation hygiene problems: unresolved merge markers, invisible control characters, trailing whitespace, a missing final newline, emoji, dash punctuation, and double hyphens in documentation prose. It does not rewrite files. Tests are exercised by `npm test` rather than included in the strict project because their mocks and dynamic harnesses would require pervasive annotations. `npm test` runs test files serially so a local run does not overlap with other repositories' test runs, and covers cue mapping, listener behavior, platform playback selection, fallback and process limits, and audio assets. The `afplay` availability test runs only on macOS, while the PowerShell audio load test runs only on Windows. CI also runs the tests under the Node 24 native coverage gate with at least 90 percent line and 85 percent branch coverage.

## Changes and review

- Change `src/logic.js` for cue decisions and add a focused test.
- Change `src/listeners.js` for event ownership, deduplication, and tree waiting, and add a focused test.
- Change `src/index.js` or `src/plugin.js` for Host wiring. Keep playback best-effort so a missing player never breaks the agent loop.
- Keep `README.md` and `README.zh-CN.md` structurally synchronized when user-visible behavior changes.
- Update [CHANGELOG.md](CHANGELOG.md) under `## Unreleased` for release-relevant changes.
- Do not modify the bundled synthesized audio assets without updating [assets/NOTICE.md](assets/NOTICE.md) and its provenance.

## Reporting defects

Describe the operating system, audio backend, DeepSeek Harness version, the exact turn outcome, and whether a subagent was involved. Redact prompts, session identifiers, credentials, and personal data from reproductions and logs.

## License

By contributing, you agree that your contribution is provided under the repository's [MIT License](LICENSE).
