# Edge TTS version comparison

**Checked:** 2026-12-05  
**Current project pin:** `edge-tts==7.3.1` in `pyproject.toml` and `uv.lock`  
**Newest compatible release checked:** `7.4.2` (2026-11-30)  
**Python used:** 3.11.14

## Recent releases

- **7.3.1 — 2026-10-13:** fixes locale-dependent parsing of the server date.
- **7.4.0 — 2026-11-29:** reorganizes/removes the old `edge_tts.util` and
  `edge_tts.data_classes` APIs; fixes synchronous streaming hangs, byte-length
  chunk splitting, and WebSocket receive timeouts. Requires Python 3.9 or newer.
- **7.4.1 — 2026-11-29:** detects early WebSocket closes. It retries a close
  before any audio with exponential backoff; a close after partial audio now
  raises `IncompleteAudio` instead of returning truncated audio. `Communicate`
  defaults to two internal retries with a one-second initial delay.
- **7.4.2 — 2026-11-30:** fixes custom connector lifetime across requests and
  voice listing. The app's CLI path uses the default connector, so this fix is
  not directly exercised by the app.

No release in this range announces a new voice. The live voice list returned by
7.3.1 and 7.4.2 was identical (315 voices); both tested app voices,
`ar-SA-HamedNeural` and `en-US-GuyNeural`, synthesized successfully.

## Synthetic benchmark

The benchmark ran in this Replit workspace shell with the same app build and
configuration; no separate Cloud Shell session was available here. Version
7.4.2 was installed in a temporary Python environment;
the project's pinned dependency and lockfile were not changed. Each round
submitted six synthetic jobs together (three sizes per language). Arabic text
contained tashkeel and used `removeTashkeel: false`; the preservation test
confirmed the cleaner returns marked Arabic and embedded English unchanged.
Temporary audio and state files were deleted after each run.

Times below are the app's logged TTS-stage duration in seconds, shown as
**round 1 / round 2**. Each of the 24 conversions completed successfully with
**1 app-level attempt and 0 app-level retries**.

| Language / size | Characters | 7.3.1 | 7.4.2 |
| --- | ---: | ---: | ---: |
| Arabic / small | 192 | 3.74 / 1.27 | 1.52 / 1.34 |
| Arabic / medium | 1,536 | 18.00 / 2.05 | 2.46 / 1.96 |
| Arabic / large | 3,552 | 19.58 / 3.57 | 14.42 / 3.87 |
| English / small | 234 | 3.55 / 1.25 | 1.50 / 1.29 |
| English / medium | 1,521 | 9.32 / 3.03 | 3.48 / 2.92 |
| English / large | 3,510 | 16.51 / 3.79 | 34.90 / 14.31 |

The large variation between rounds (including for the same installed version)
shows substantial service/network timing noise. These results do **not** prove a
reliable speed improvement; the long English sample was slower on 7.4.2 in both
rounds. The benchmark also did not force a connection failure, so zero observed
retries cannot measure the new internal retry behavior in 7.4.1.

## Compatibility and recommendation

7.4.2 declares Python `>=3.9`, and its CLI successfully converted all six Arabic
and English samples in this Python 3.11.14 environment. The app workflow tests
and tashkeel-preservation tests passed, and both release versions returned the
same voice list. This establishes basic compatibility, but not recovery behavior
under an interrupted connection.

On 2026-12-06, the app was tested again on 7.4.2: all six synthetic jobs (Arabic
and English, small/medium/large) completed with one app-level attempt and zero
retries. A same-text, same-voice blind listening pair was generated; the user
preferred sample B, which was 7.4.2. This is a useful preference signal, not
proof of a general quality gain; the live Microsoft service can vary independently.

**Recommendation: pin 7.4.2.** It passed the app's Arabic/English workflow and
tashkeel tests, its 7.4.1 release adds safer handling for interrupted WebSocket
audio, and the user preferred its blind sample. The timing comparison remains
too noisy to claim a dependable speed improvement; no new voices were found.

## Sources

- [7.3.1 release notes](https://github.com/rany2/edge-tts/releases/tag/7.3.1)
- [7.4.0 release notes](https://github.com/rany2/edge-tts/releases/tag/7.4.0)
- [7.4.1 release notes](https://github.com/rany2/edge-tts/releases/tag/7.4.1)
- [7.4.2 release notes](https://github.com/rany2/edge-tts/releases/tag/7.4.2)
- [7.4.2 package metadata on PyPI](https://pypi.org/project/edge-tts/7.4.2/)
