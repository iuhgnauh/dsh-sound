# Audio assets

The bundled cues are synthesized by this project, not taken from an external
recording or sound library. They are distributed under the project's MIT license.
Cue naming and interaction design are inspired by [danielwh2/cuelume](https://github.com/danielwh2/cuelume).

| Cue | Use |
|---|---|
| `chime` | Reply complete |
| `success` | Goal complete |
| `error` | Final error |
| `bloom` | Attention required |
| `loading` | Prompt accepted |

## Regeneration

From a source checkout on macOS with Node.js 24 or later, run:

```sh
node scripts/render-audio.mjs
```

The generator synthesizes mono 44.1 kHz audio and writes PCM WAV and AAC M4A.
It uses the macOS `afconvert` encoder, whose output bytes may vary by system
version. `loading.wav` is rendered at 85% amplitude; on macOS the player
applies that gain to `loading.m4a` at playback time. The generator is only
needed to rebuild the assets and is not shipped in the npm package.
