---
name: playback-verify
description: "Model-based verification for Canvas StoryMonitor playback timing, timer cancellation, story switching, action skipping, and completion logging. Use whenever a change touches src/pages/Canvas/DevTools.tsx, src/pages/Canvas/playback.ts, or src/pages/Canvas/CanvasContext.ts."
---

# Playback Verification (`StoryMonitor`)

## Property, Harm, and Tool Choice

- **Property**: A cancelled playback run must never move a different story or log a completion, each finished run must log `completeStory` strictly once (only after a real playback advance), a disabled Play or Stop click must not log `play` or `stop`, and after every step the selected action, elapsed time, play/stop button guards, and completion, play, and stop counts must match the independent playback model.
- **Harm**: Stale timer jumps move the author's timeline cursor onto the wrong action in a different story, leaked elapsed offsets or timer resets corrupt playback timing, and duplicate or false `completeStory` events corrupt playback analytics.
- **Tool choice**: Model-based testing (MBT) with Jest fake timers (`jest@24.9.0`, `react-scripts@3.4.1`, `@testing-library/react@10.0.2`) driving the real React `StoryMonitor` adapter against an independent TypeScript reference model (`src/pages/Canvas/playbackModel.ts`) that imports zero production timing helpers. No code-level formal verifier checks React hooks, Redux DevTools lifted state, and browser timers directly, and the primary risk is stateful event interleaving across real `useEffect` cleanups and `setTimeout` callbacks.

## Coverage Record

| Covered production file & symbol | Model / harness element |
| --- | --- |
| `src/pages/Canvas/DevTools.tsx` — `StoryMonitor` playback `useEffect` (`planPlaybackStep`, `setTimeout`, `timerTokenRef`, `runningStepRef`, `advancedTargetRef`, `hasCompletedRunRef`, `analytics.logEvent({ type: 'completeStory' })`) | `stepPlaybackModel` (`play`, `resume`, `skip`, `advance`, `fireStaleCallbacks`) and `createVirtualClock` in `src/pages/Canvas/playbackModelRunner.tsx` |
| `src/pages/Canvas/DevTools.tsx` — `clearPendingTimer`, `cancelPlayback`, Stop button `onClick` (with `!canStop` guard) | `stepPlaybackModel` (`stop`, `pause`, `switchStory`, `unmount`), cancelled timer tracking, `ObservablePlaybackSnapshot.canStop`, and `fireStaleCallbacks` |
| `src/pages/Canvas/DevTools.tsx` — Pause button `onClick` (`computePausedElapsedMs` using `runningStepRef`) | `stepPlaybackModel` (`pause`, `PendingTimerSpec.carriedElapsed`) and `advance` exact deadline stepping |
| `src/pages/Canvas/DevTools.tsx` — Play button `onClick` (with `!canPlay` guard) and Stop button `onClick` (with `!canStop` guard), `canPlay` / `canStop` `aria-disabled` guards | `stepPlaybackModel` (`play`, `resume`, `stop`) `playCount` / `stopCount`, `ObservablePlaybackSnapshot.canPlay` / `canStop`, and synthetic-click regression (`F5`) |
| `src/pages/Canvas/DevTools.tsx` — story-switch `useEffect` (`currentStoryId`, `activeStoryIdRef`, `reset`, `deleteAll`) | `stepPlaybackModel` (`switchStory`) and `ModelPlaybackHarness` rerender |
| `src/pages/Canvas/DevTools.tsx` — card `onClick` (`jumpToAction`, `setElapsedTime`) | `stepPlaybackModel` (`seek`) via `.action-card` click |
| `src/pages/Canvas/DevTools.tsx` — `toggleAction` (actual cursor `isCurrentAction` check and elapsed reset on displacement) and Toggle visibility button (`[title="Toggle visibility"]`) | `stepPlaybackModel` (`skip`) via `[title="Toggle visibility"]` click, plus `F1`–`F4` default regressions |
| `src/pages/Canvas/DevTools.tsx` — unmount cleanup (`return clearPendingTimer`) | `stepPlaybackModel` (`unmount`), `rendered.unmount()`, post-unmount `advance`, `fireStaleCallbacks`, and `console.error` check |
| `src/pages/Canvas/playback.ts` — `selectPlaybackCursor`, `planPlaybackStep` (including `hasAdvanced`), `computePausedElapsedMs`, `computeRemainingDelayMs`, `getNormalizedElapsedMs`, `canStopPlayback`, `getStepDurationMs`, `getNextActiveActionId` | Verified transitively through real `StoryMonitor` execution without importing `playback.ts` into `playbackModel.ts` |

Verification files:

- Independent model, PRNG, generator, shrinker, and coverage summary: `src/pages/Canvas/playbackModel.ts`
- Real React/Redux adapter harness and virtual clock: `src/pages/Canvas/playbackModelRunner.tsx`
- Default passing model-based regression suite (zero skipped tests): `src/pages/Canvas/playbackModel.test.tsx`

## Sync Commit and Staleness Check

- **Sync commit**: `71d3f565b524ee5e4164a72806f2174d249870c1`
- **Staleness check**:

```bash
git diff --stat 71d3f565b524ee5e4164a72806f2174d249870c1..HEAD -- src/pages/Canvas/DevTools.tsx src/pages/Canvas/playback.ts src/pages/Canvas/CanvasContext.ts
```

If that diff is non-empty, audit every changed branch in `DevTools.tsx`, `playback.ts`, and `CanvasContext.ts` before trusting a pass.

## Run Command, Pinned Versions, Runtime, and Exit Codes

Run the verification suite with one command:

```bash
CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx
```

- **Pinned tool versions** (from `package-lock.json` and `.nvmrc`):
  - `node`: `v24.24.0`
  - `react-scripts`: `3.4.1`
  - `jest`: `24.9.0`
  - `@testing-library/react`: `10.0.2`
  - `react`: `16.13.1`
  - `typescript`: `3.8.3`
  - `eslint`: `6.8.0`
- **Expected run time**: about 45–70 seconds.
- **Exit codes**:
  - `0`: All 11 default tests (hide-first-card switch histories, cancellation/unmount/single-completion checks, `F1`–`F5` regressions, `seed=1014`, minimizer self-check, all 25/25 generated histories `1001..1025`, and coverage assertions) passed with zero skipped tests, zero mismatches, and zero console errors.
  - `1`: At least one step diverged from the independent model (Jest prints the seed, initial story, minimized command sequence, failing step, and expected vs. actual snapshot) or a runtime/compilation error occurred.

## Bounds, Seeds, Assumptions, and Exclusions

- **Story catalog (`STORY_CATALOG`)**:
  - `s1`: `[1000, 2000, 0]`
  - `s2`: `[500, 0, 1500, 0]`
  - `s3`: `[1000, 2000, 5000]` (nonzero terminal duration; exercises VS-3 negative-index wraparound paths)
  - `s4`: `[1200]` (single action)
  - `s5`: `[0, 0, 0]` (chained 0ms steps)
  - `s0`: `[]` (empty story, `@@INIT` only)
- **Generated history bounds**:
  - PRNG: deterministic Park-Miller LCG (`(seed * 48271) % 2147483647`).
  - Passing baseline seeds (`BASELINE_SEEDS`): all 25/25 seeds (`1001..1025`), 14–28 steps per history, 543 total steps across all 10 commands (`play`: 95, `pause`: 5, `resume`: 1, `stop`: 32, `seek`: 74, `skip`: 46, `switchStory`: 36, `unmount`: 9, `advance`: 168, `fireStaleCallbacks`: 77), 3 completed runs, 20 cancelled timers, 12 advances past old cancelled deadlines, 13 distinct visited abstract states.
  - Maximum 0ms timer chain hops per advance: 64 in harness (`MAX_CLOCK_HOPS`), 32 in model (`MAX_ZERO_MS_HOPS`).
- **Assumptions**:
  - Virtual clock (`createVirtualClock`) steps across scheduled `setTimeout` deadlines, flushing React `act()` between timer hops so `Date.now()` equals each timer's fire timestamp.
  - Every step checks `mounted`, `storyId`, `selectedActionId`, `isPlaying`, `elapsedTime`, `completionCount`, `playCount`, `stopCount`, `canPlay`, `canStop`, and `console.error` count.
- **Exclusions**:
  - Generated histories provide bounded evidence over sampled schedules, not an exhaustive proof over unbounded histories or story sizes.
  - Does not cover `<audio>` element synchronization. That contract is `src/pages/Canvas/audioSync.ts` and `src/pages/Canvas/audioSync.test.tsx`: stop pauses and rewinds, seek and a hidden current card move `currentTime` to the monitor offset, a source with no audio stops the outgoing element, and a new source waits for `loadedmetadata` before playing. Also excludes `Progress.tsx` interval percentage rendering, action insertion/deletion/reordering/sweep, mid-play `ActionCardForm` duration edits, `deleteAll` popover flow, real browser layout/CSS, and Firestore persistence.

## Baseline Findings Status at `71d3f56`

- **Open findings**: None. All 5 findings identified at `ad3457d` (`F1`–`F5`, including generated `seed=1014`) were fixed in `71d3f565b524ee5e4164a72806f2174d249870c1` and promoted into always-on default coverage in `src/pages/Canvas/playbackModel.test.tsx` with zero skipped tests:
  - `F1`: mid-play hide of the only remaining active future card stops without logging `completeStory` (both from initial play and after an earlier auto-advance).
  - `F2` (and `seed=1014`): hiding the selected card while paused clears `elapsedTime` on cursor displacement.
  - `F3`: hiding a past card after auto-advance keeps the actual cursor (`currentActionId`).
  - `F4`: hiding an intermediate future card mid-play preserves elapsed time across reschedule and subsequent pause/resume.
  - `F5`: synthetic DOM clicks on disabled `Play story` and `Stop story` are guarded in JS (`if (!canPlay) return`, `if (!canStop) return`) and log neither `play` nor `stop` nor `completeStory`. Removing either guard fails with `playCount` or `stopCount` expected `0` actual `1`.

## Reading Failures and Classifying Drift vs. Bug

When a check fails:

1. Read the minimized counterexample printed by Jest (seed, initial story, numbered steps, and expected vs. actual fields).
2. Replay each step against `src/pages/Canvas/DevTools.tsx` and `src/pages/Canvas/playback.ts`.
3. Classify the failure:
   - **Drift**: A step in `playbackModel.ts` or `playbackModelRunner.tsx` does not match what the real UI can perform or what the documented contract promises. Fix the model or harness and explain what was wrong.
   - **Bug**: Every step happens in the real code and violates the playback property. Keep the model unweakened, preserve the minimized sequence as a regression, and report the bug and introducing commit.
   - **Unresolved finding**: Keep it clearly separated from passing regressions until a production fix lands.

## Updating the Verification After Intentional Changes

1. Diff covered paths from the sync commit to `HEAD` and audit every changed branch in `DevTools.tsx`, `playback.ts`, and `CanvasContext.ts`.
2. If a change intentionally alters the playback contract: record the old contract wording, the new contract wording, and the commit/ticket/test evidence before updating `playbackModel.ts`. Keep bounds and seed coverage at least as strong as before, or explicitly report any reduction.
3. Prove the updated verification against scratch mutations that break the property (defeating cancellation and emitting duplicate completion), confirm the check catches each break for the expected reason, then revert the scratch mutations and confirm the baseline passes.
4. **Sync commit rule**: Move the sync commit in this file forward only after confirming that `playbackModel.ts`, `playbackModelRunner.tsx`, `playbackModel.test.tsx`, and this skill accurately describe the code at the new commit. Never advance the sync commit to make a stale check look current.
