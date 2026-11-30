# Hybrid design decisions, status and next steps

What was built for the hackathon, why, and what is still open. Update this file when a
decision changes or an item is done.

## Built (2026-11-28) and the judging criterion each serves

| Feature | Why | Code | Criterion |
|---|---|---|---|
| Long-input router | The SDK picks Nano whenever it exists, even if the prompt overflows its 9,216 tokens. On *On-device first*, such prompts go `ONLY_IN_CLOUD`; on *On-device only* they are refused with an explanation. Matches the hackathon's own "long documents to the cloud" example. | `providers/firebase-routing.js` (`chooseRequestMode`), `routeRequest` in `providers/firebase-backend.js` | Tech, Idea |
| Answer-source chip | Users must see when text left the device. From `inferenceSource`. | `describeAnswerSource`, `showAnswerSource` in `sidebar/ui/response-actions.js` | Design, Impact |
| Hybrid structured output | Memory tool and chat compaction get schema-constrained JSON on both Nano and cloud. | `generateJson` in `firebase-backend.js`, `askProviderForJson` in `sidebar/backends/structured-output.js` | Tech |
| Remote Config model names | Production checklist recommendation; swap retired models without a release. Only stable Gemini text models accepted. Fetched only on cloud routes. | `providers/firebase-remote-config.js`, `applyCloudModelNames` in `providers/firebase-settings.js` | Tech (extra Firebase product) |
| Live Remote Config + "cloud failed" chip (2026-11-28) | A console publish now reaches an open panel (`onConfigUpdate`), instead of waiting out the 1-hour fetch cache. On *Cloud first* the SDK silently answers on-device when the cloud call fails (App Check 403 seen in a real run); the chip now says "cloud failed". `scripts/firebase-diagnose.mjs` checks App Check / Remote Config / realtime from Node. | `watchCloudModelNames` in `providers/firebase-remote-config.js`, `reasonAfterAnswer` in `providers/firebase-routing.js` | Tech, Design |
| Cloud deadline + "cloud too slow" chip (2026-11-30) | A silent cloud model (seen with `gemini-4-hydrogen`) left the panel on "…" with every later answer queued behind it: the SDK waits 180 s and never falls back for silence. Now a cloud answer must show text within 60 s; *Cloud first* then asks Nano once (chip "cloud too slow"), *Cloud only*/no Nano shows an error. The memory tool's JSON call has the same deadline. Not yet checked in a browser. | `runWithCloudDeadline` in `providers/firebase-cloud-deadline.js` | Tech |
| Memory tool waits past the cloud deadline (2026-11-30) | "I am doctor" on `gemini-4-hydrogen` saved nothing: the sidebar aborted the memory JSON call after 30 s, before the 60 s Firebase deadline, and only logged a console warning. Now it waits `MEMORY_TOOL_TIMEOUT_MS` (120 s), a failed check shows a chat note, and each check is an explicit state machine (`start → skipped | asking → applying → done | failed`) whose last stage shows as "Memory" in the debug panel. `CHAT_COMPACT_TIMEOUT_MS` (60 s) still equals the cloud deadline. Not yet checked in a browser. | `learnFromMessage` in `sidebar/memory/memory-tool.js` | Tech |
| Mid-stream silence + "cut off" chip (2026-11-30) | `gemini-4-hydrogen` sent a few lines, then nothing: the panel stayed on "generating" until Stop, because the first-text deadline switched off at the first text and the SDK clears its own 180 s timer once `fetch()` returns headers (`finally{clearTimeout(a)}` in `vendor/firebase-ai.js`), so the body stream has no timeout. The deadline now has an explicit `answering → stalled` move: every piece of text restarts a 30 s silence timer (`timing.cloudSilenceMs`); on silence the stream is aborted, the text so far kept with a "cut off" note, and Nano is *not* asked (the user already sees the cloud's answer). Chip: "☁️ Cloud · <model> · cut off". Every way an attempt ends is an explicit state (`waiting → answering → finished | stalled | failed-mid-answer | stopped`, `waiting → timed-out | failed | finished | stopped`, move table `NEXT`), and `afterFailedAttempt` has one branch per end state; what happened is a `FALLBACK` value (`none | timed-out | failed | stalled`, in `firebase-routing.js`, mapped to a reason by `REASON_AFTER_FALLBACK`), never a truthy string. Not yet checked in a browser. | `startFirstTextDeadline`, `cutOffNote` in `providers/firebase-cloud-deadline.js`; tests `tests/firebase/cloud-stall.mjs`, `tests/panel/firebase-cloud-deadline.mjs` | Tech, Design |
| App Check debug token | Required by AI Logic; reCAPTCHA can't load in MV3. | `initializeAppCheckForExtension` | Requirement |
| "Cloud & internet" switch, on-device default | Private by default; one click guarantees no network. | `providers/firebase-settings.js` | Impact, Design |

Fixed constraints in this repo: free-tier cloud models only (`gemini-3.5-flash-lite`,
`gemini-4-hydrogen`; `gemini-3.8-flash` is also free and could be added); no Firebase code
in `sidebar/` (only `provider-hook.js` / `structured-output.js` talk to the provider);
real config only in git-ignored `firebase-settings.local.js`.

## Not verified in a real browser yet

- Cloud `responseSchema` accepting the trimmed schema (`toCloudSchema`).
- `onDeviceParams.promptOptions.responseConstraint` passing through the SDK to Nano.
- A real Remote Config fetch from the extension page. From Node (`scripts/firebase-diagnose.mjs`,
  2026-11-28) fetch and the realtime stream both work for this project; the extension page
  itself is still unchecked.
- The token estimate (3 chars/token) against real Nano limits on long pages.

Try in `dist/mylocalai-firebase-hybrid` after `node scripts/build.mjs firebase-hybrid`.

## Ideas not done (ranked by likely judging value)

1. **Demo video (required, ≤ 3 min).** Suggested flow: on-device chat with ⚡ chip →
   paste a long report on *On-device first* → ☁️ "too long for on-device" chip →
   switch "Cloud & internet" off → same long message is refused, nothing sent → memory
   learned via structured output → Remote Config changes the cloud model live.
2. ~~Summarizer API before the cloud~~ — **built 2026-11-30** (`providers/firebase-shrink.js`):
   on "On-device first" / "On-device only", a page or selection too long for Nano is summarised
   by Chrome's Summarizer (chunked by `inputQuota`, max 8 chunks); the typed question is never
   rewritten. Chip: "summarized on device". Unverified in a real browser.
3. **Firebase Authentication + Firestore** to sync memories / saved prompts across
   devices (another two Firebase products; must stay opt-in and off for on-device only).
4. Remote Config for the system prompt and the routing threshold.
5. ~~Limited-use App Check tokens~~ — **built 2026-11-30** (`getAI(..., { useLimitedUseAppCheckTokens: true })`).
   Unverified with the debug-token flow in a real browser.
6. Multi-platform (Android/iOS) — the Grand Prize favours it, but it's a separate app.
