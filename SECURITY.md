# Security Policy

`dsh-sound` is a local DeepSeek Harness Host plugin. It runs in the Host process and keeps no persistent state.

## Supported versions

| Version or branch | Support |
|---|---|
| Latest local revision | Best-effort fixes |
| Older revisions | Not supported |

## Reporting a vulnerability

Never post vulnerability details or credentials in a public issue. Use GitHub Private Vulnerability Reporting on this repository to submit a private report.

## Response and disclosure

Reports are handled on a best-effort basis. A fix is prepared before public disclosure, and disclosure waits until affected users have a reasonable mitigation or upgrade path.

## Scope

In scope:

- the injection entry in `src/index.js` and the plugin registration and disposal in `src/plugin.js`;
- the listener state machine, request deduplication, and subagent tree waiting in `src/listeners.js`;
- the pure cue decisions in `src/logic.js`;
- the local player invocation, argument passing, and process limits in `src/playback.js`;
- the bundled synthesized audio assets and their provenance notice.

Out of scope:

- DeepSeek Harness itself;
- operating system players, audio services, hardware, and system volume;
- other plugins that listen to the same session events.

Trust boundaries:

- The published package has no runtime npm dependencies. Development checks use only the pinned `typescript` and `@types/node` packages installed with `npm ci --ignore-scripts`.
- The plugin makes no network requests and reads no credentials.
- It passes only bundled audio paths to the player and does not interpolate paths into shell or PowerShell source. Linux resolves player executables from the Host's `PATH`; use a trusted `PATH`.
- It passes a minimal, platform-specific environment to each player process instead of the full Host environment.
- It subscribes to Host events for accepted root prompts (`agent/inbox/inserted`), agent status (`agent/status`), Goal updates (`goal/changed`), root session turns (`session/event` for `turn/start` and `turn/end`), session and agent disposal (`session/disposed`, `agent/disposed`), and the question and approval waterfalls (`user-questions/request`, `approval/request`).
- It writes no session data and keeps no persistent state.
- Playback failures are contained and never change the task outcome.
