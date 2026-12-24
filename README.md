# dsh-sound

English | [简体中文](README.zh-CN.md)

Local sound cue plugin for DeepSeek Harness: plays audio alerts on the Host when the root agent accepts a prompt, finishes, fails, or needs attention.

## Overview

`dsh-sound` plays bundled synthesized cues directly on the DSH Host with no settings UI, no build step, and zero runtime dependencies. Verified on macOS, with best-effort playback on Windows and Linux.

## Quick start

Requires DeepSeek Harness `^0.3.0-alpha.1 || ^0.4.0-alpha.1` and Node.js 24.22.3+ (26.x needs 26.13.1+).

| Host | Support | Playback requirement |
| --- | --- | --- |
| macOS | Verified | Built-in `/usr/bin/afplay` |
| Windows | Best-effort | Built-in Windows PowerShell and an active audio output |
| Linux | Best-effort | Audio output and `pw-play`, `paplay`, or `aplay` on `PATH` |

```sh
dsh plugin --profile web add github:iuhgnauh/dsh-sound
# Replace "web" with "desktop", "tui", or another profile name as needed
```

## Usage

Enable the plugin on the **Plugins** page, then send a short message in a regular chat and wait for the reply to finish to confirm playback.

## Cue mapping

| Event | Cue |
| --- | --- |
| User prompt accepted in root session | `loading` |
| Ordinary reply completed | `chime` |
| Explicit Goal completed | `success` |
| Final turn ended with error | `error` |
| Question, approval, or blocked execution | `bloom` |

Subagent turns, canceled turns, and `max-tokens` turns stay silent. Completion cues also stay silent while a Goal is active, paused, or blocked; completing that Goal plays `success` instead of `chime`.

## Limitations

- **Host-side only**: Plays on the machine running DSH Host, not in a remote browser.
- **Audio only**: Does not show OS notifications or provide a volume slider.
- **Bounded playback**: At most 4 cues play concurrently; each player stops after 10 seconds and excess cues are skipped.
- **Completion guards**: Completion cues rely on root-idle, Goal, and subagent-tree checks; if a Goal is active/paused/blocked or a check is unavailable, playback stays silent.
- **Platform coverage**: End-to-end audio is verified on macOS; Windows and Linux are best-effort without continuous hardware audio CI.

## Documentation

- [Plugin details](docs/DETAIL.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)

## License

Plugin code: [MITNC-1.0](LICENSE) (MIT + NO CLAUDE; Anthropic, PBC and its affiliates, personnel, and automated systems are excluded from all rights). See [assets/NOTICE.md](assets/NOTICE.md) for bundled audio provenance.

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
