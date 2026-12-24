# Changelog

User-facing history for `dsh-sound`.

## Unreleased

## 0.0.1 - 2026-12-24

- Play Host-side sound cues on macOS, Windows, and Linux for accepted root prompts, ordinary completions, explicit Goal completions, blocked Goals, final errors, and attention requests on DeepSeek Harness `^0.3.0-alpha.1 || ^0.4.0-alpha.1`.
- Wait for root Agent `idle` state and settled subagent tree work before announcing completion, while suppressing stale or superseded cues.
- Bundle synthesized `.m4a` and `.wav` cues with bounded playback concurrency, minimal player environments, timeout cleanup, and zero runtime dependencies.
