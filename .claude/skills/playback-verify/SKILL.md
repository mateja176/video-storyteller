---
name: playback-verify
description: "Model-based verification for Canvas StoryMonitor playback timing, timer cancellation, story switching, action skipping, and completion logging. Use whenever a change touches src/pages/Canvas/DevTools.tsx, src/pages/Canvas/playback.ts, or src/pages/Canvas/CanvasContext.ts."
---

# Playback Verification (`StoryMonitor`)

## Property, Harm, and Tool Choice

- **Property**: A cancelled playback run must never move a different story or log a completion, each finished run must log `completeStory` strictly once, and after every step the selected action, elapsed time, play/stop button guards, and completion count must match the independent playback model.
- **Harm**: Stale timer jumps move the author's timeline cursor onto the wrong action in a different story and duplicate or false `completeStory` events corrupt playback analytics.
- **Tool choice**: Model-based testing (MBT) with Jest fake timers (`jest@24.9.0`, `react-scripts@3.4.1`, `@testing-library/react@10.0.2`) driving the real React `StoryMonitor` adapter against an independent TypeScript reference model (`src/pages/Canvas/playbackModel.ts`) that imports zero production timing helpers. No code-level formal verifier checks React hooks, Redux DevTools lifted state, and browser timers directly, and the primary risk is stateful event interleaving across real `useEffect` cleanups and `setTimeout` callbacks.

## Coverage Record

| Covered production file & symbol | Model / harness element |
| --- | --- |
| `src/pages/Canvas/DevTools.tsx` — `StoryMonitor` playback `useEffect` (`planPlaybackStep`, `setTimeout`, `timerTokenRef`, `hasCompletedRunRef`, `analytics.logEvent({ type: 'completeStory' })`) | `stepPlaybackModel` (`play`, `resume`, `advance`, `fireStaleCallbacks`) and `createVirtualClock` in `src/pages/Canvas/playbackModelRunner.tsx` |
| `src/pages/Canvas/DevTools.tsx` — `clearPendingTimer`, `cancelPlayback`, Stop button `onClick` | `stepPlaybackModel` (`stop`, `pause`, `switchStory`, `unmount`), cancelled timer tracking and `fireStaleCallbacks` |
| `src/pages/Canvas/DevTools.tsx` — Pause button `onClick` (`computePausedElapsedMs`) | `stepPlaybackModel` (`pause`) and `advance` exact deadline stepping |
| `src/pages/Canvas/DevTools.tsx` — Play button `onClick`, `canPlay` / `canStop` `aria-disabled` guards | `stepPlaybackModel` (`play`, `resume`), `ObservablePlaybackSnapshot.canPlay` / `canStop` checked after every step |
| `src/pages/Canvas/DevTools.tsx` — story-switch `useEffect` (`currentStoryId`, `activeStoryIdRef`, `reset`, `deleteAll`) | `stepPlaybackModel` (`switchStory`) and `ModelPlaybackHarness` rerender |
| `src/pages/Canvas/DevTools.tsx` — card `onClick` (`jumpToAction`, `setElapsedTime`) | `stepPlaybackModel` (`seek`) via `.action-card` click |
| `src/pages/Canvas/DevTools.tsx` — `toggleAction` and Toggle visibility button (`[title="Toggle visibility"]`) | `stepPlaybackModel` (`skip`) via `[title="Toggle visibility"]` click |
| `src/pages/Canvas/DevTools.tsx` — unmount cleanup (`return clearPendingTimer`) | `stepPlaybackModel` (`unmount`), `rendered.unmount()`, post-unmount `advance`, `fireStaleCallbacks`, and `console.error` check |
| `src/pages/Canvas/playback.ts` — `selectPlaybackCursor`, `planPlaybackStep`, `computePausedElapsedMs`, `computeRemainingDelayMs`, `canStopPlayback`, `getStepDurationMs`, `getNextActiveActionId` | Verified transitively through real `StoryMonitor` execution without importing `playback.ts` into `playbackModel.ts` |

Verification files:

- Independent model, PRNG, generator, shrinker, and coverage summary: `src/pages/Canvas/playbackModel.ts`
- Real React/Redux adapter harness and virtual clock: `src/pages/Canvas/playbackModelRunner.tsx`
- Passing baseline suite and opt-in known-finding replays: `src/pages/Canvas/playbackModel.test.tsx`

## Sync Commit and Staleness Check

- **Sync commit**: `ad3457d57fcdf4c0e976f515db60118e59018fa1`
- **Staleness check**:

```bash
git diff --stat ad3457d57fcdf4c0e976f515db60118e59018fa1..HEAD -- src/pages/Canvas/DevTools.tsx src/pages/Canvas/playback.ts src/pages/Canvas/CanvasContext.ts
```

If that diff is non-empty, audit every changed branch in `DevTools.tsx`, `playback.ts`, and `CanvasContext.ts` before trusting a pass.

## Run Command, Pinned Versions, Runtime, and Exit Codes

Run the passing baseline check with one command:

```bash
CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx
```

Replay all known findings (`F1`–`F5` and `seed=1014`) against the real adapter:

```bash
PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1 CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx -t "known findings"
```

Replay a single known finding (replace `F1` with `F2`, `seed 1014`, `F3`, `F4`, or `F5`):

```bash
PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1 CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx -t "F1"
```

- **Pinned tool versions** (from `package-lock.json` and `.nvmrc`):
  - `node`: `v24.24.0`
  - `react-scripts`: `3.4.1`
  - `jest`: `24.9.0`
  - `@testing-library/react`: `10.0.2`
  - `react`: `16.13.1`
  - `typescript`: `3.8.3`
  - `eslint`: `6.8.0`
- **Expected run time**: ~25–35 seconds for the baseline suite; ~35–45 seconds for the opt-in known-findings replay.
- **Exit codes**:
  - `0`: All baseline scenario regressions, the 24/25 generated-history regression seeds, and coverage assertions passed with zero mismatches and zero console errors.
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
  - Explored seed window: `1001..1025` (25 seeds), 14–28 steps per history.
  - Passing baseline seeds (`BASELINE_SEEDS`): 24 seeds (`1001..1013`, `1015..1025`), 525 total steps across all 10 commands (`play`, `pause`, `resume`, `stop`, `seek`, `skip`, `switchStory`, `unmount`, `advance`, `fireStaleCallbacks`), 3 completed runs, 18 cancelled timers, 11 advances past old cancelled deadlines, 12 distinct visited abstract states.
  - Known-failing seed (`KNOWN_FAILING_SEED`): `1014` (18 steps, minimizes to 4 steps reproducing `F2`).
  - Maximum 0ms timer chain hops per advance: 64 in harness (`MAX_CLOCK_HOPS`), 32 in model (`MAX_ZERO_MS_HOPS`).
- **Assumptions**:
  - Virtual clock (`createVirtualClock`) steps across scheduled `setTimeout` deadlines, flushing React `act()` between timer hops so `Date.now()` equals each timer's fire timestamp.
  - Standard baseline runs respect Material-UI's `aria-disabled="true"` attribute on Play and Stop `ListItem` controls (matching mouse behavior under CSS `pointer-events: none`) while asserting after every step that `aria-disabled` matches the model's `canPlay` and `canStop`. Synthetic DOM clicks bypassing `aria-disabled` are captured separately as `F5`.
- **Exclusions**:
  - Generated histories sample the command space within bounds; a pass is not an exhaustive proof over unbounded histories or story sizes.
  - Does not cover `<audio>` element synchronization in `Canvas.tsx`, `Progress.tsx` interval percentage rendering, action insertion/deletion/reordering/sweep, mid-play `ActionCardForm` duration edits, `deleteAll` popover flow, real browser layout/CSS, or Firestore persistence.

## Known Findings at `ad3457d`

The baseline leaves production code unchanged. `F1`–`F4` are confirmed unresolved implementation defects in `src/pages/Canvas/DevTools.tsx` (release blockers); `F5` is a test-harness / DOM-guard boundary finding. None of them are weakened in `playbackModel.ts`.

### F1 — Mid-play hide of the only remaining active future card logs a false `completeStory`

- **Replay command**: `PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1 CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx -t "F1"`
- **Minimized counterexample** (`initialStory=s1 [1000, 2000, 0]`, 4 steps):
  1. Author clicks card 1 (`seek(1)`), selecting action `1`.
  2. Author clicks Toggle visibility on card 2 (`skip(2)`), hiding action `2`.
  3. Author clicks Play (`play`), scheduling a 1000ms timer toward action `3`.
  4. Author clicks Toggle visibility on card 3 (`skip(3)`) while the run is still active on card 1.
- **Result**: Expected playback to stop without logging completion (`completionCount = 0`). Actual: `planPlaybackStep` (`playback.ts:229-237`) returns `{ type: 'complete', lastActiveActionId: 1 }` and `StoryMonitor` (`DevTools.tsx:344-352`) logs `completeStory` (`completionCount = 1`).

### F2 — Hiding the selected card while paused leaks `elapsedTime` onto the new selected card (also hit by `seed=1014`)

- **Replay commands**:
  - `PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1 CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx -t "F2:"`
  - `PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1 CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx -t "seed 1014"`
- **Minimized counterexample (card 2, `initialStory=s1`, 4 steps)**:
  1. Author clicks card 2 (`seek(2)`).
  2. Author clicks Play (`play`).
  3. Author clicks Pause (`pause`), recording paused `elapsedTime = 0` (or `400` after `advance(400ms)`).
  4. Author clicks Toggle visibility on card 2 (`skip(2)`).
- **Minimized counterexample (`seed=1014`, `initialStory=s1`, minimized `18 -> 4` steps)**:
  1. `seek(1)` -> 2. `play` -> 3. `pause` -> 4. `skip(1)`.
- **Result**: `toggleAction` (`DevTools.tsx:574-588`) moves `currentStateIndex` to the preceding action (`1` or `0`), but never calls `setElapsedTime(initialElapsedTime)`. Expected `elapsedTime = -1` and `canStop = false`; actual `elapsedTime = 0` (or `400`) and `canStop = true`.

### F3 — Hiding a past `lastJumpedToActionId` card after auto-advance yanks the cursor backwards

- **Replay command**: `PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1 CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx -t "F3"`
- **Minimized counterexample** (`initialStory=s1 [1000, 2000, 0]`, 4 steps):
  1. Author clicks card 1 (`seek(1)`), setting `lastJumpedToActionId = 1`.
  2. Author clicks Play (`play`).
  3. Virtual clock advances 1000ms (`advance(1000ms)`), auto-advancing `currentStateIndex` to `2` while `lastJumpedToActionId` remains `1`.
  4. Author clicks Toggle visibility on card 1 (`skip(1)`).
- **Result**: `toggleAction` (`DevTools.tsx:579-585`) checks `isLastJumpedToAction` instead of current cursor position and dispatches `jumpToAction(0)`, yanking `selectedActionId` backwards from `2` to `0`.

### F4 — Hiding an intermediate future card mid-play restarts the current step timer from full duration

- **Replay command**: `PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1 CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx -t "F4"`
- **Minimized counterexample** (`initialStory=s1 [1000, 2000, 0]`, 5 steps):
  1. Author clicks card 1 (`seek(1)`).
  2. Author clicks Play (`play`), starting card 1's 1000ms step.
  3. Virtual clock advances 400ms (`advance(400ms)`).
  4. Author clicks Toggle visibility on card 2 (`skip(2)`), changing `nextActiveActionId` from `2` to `3`.
  5. Virtual clock advances 600ms (`advance(600ms)`, reaching 1000ms total on card 1).
- **Result**: The playback `useEffect` (`DevTools.tsx:301-339`) re-runs on `nextActiveActionId` change and computes `delayMs` from `elapsedTimeRef.current` (`-1`), scheduling a fresh 1000ms timer from `t = 400ms`. At `t = 1000ms`, expected `selectedActionId = 3, isPlaying = false, completionCount = 1`; actual `selectedActionId = 1, isPlaying = true, completionCount = 0`.

### F5 (Harness Boundary) — Disabled Play `ListItem` has no JS guard in `onClick`

- **Replay command**: `PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1 CI=true npx react-scripts test --watchAll=false src/pages/Canvas/playbackModel.test.tsx -t "F5"`
- **Minimal sequence** (`initialStory=s1 [1000, 2000, 0]`, 1 step with `bypassAriaDisabledOnPlay: true`):
  1. At terminal action `3` where `Play story` has `aria-disabled="true"`, a synthetic DOM click fires `onClick` (`DevTools.tsx:637-642`).
- **Result**: Expected no-op (`completionCount = 0`); actual `completionCount = 1` (`completeStory` logged). Real mouse clicks are blocked by Material-UI's CSS `pointer-events: none`, so `F5` is tracked as a harness/DOM-guard boundary finding.

## Reading Failures and Classifying Drift vs. Bug

When a check fails:

1. Read the minimized counterexample printed by Jest (seed, initial story, numbered steps, and expected vs. actual fields).
2. Replay each step mentally or with a targeted `-t` run against `src/pages/Canvas/DevTools.tsx` and `src/pages/Canvas/playback.ts`.
3. Classify the failure:
   - **Drift**: A step in `playbackModel.ts` or `playbackModelRunner.tsx` does not match what the real UI can perform or what the documented contract promises. Fix the model or harness and explain what was wrong.
   - **Bug**: Every step happens in the real code and violates the playback property. Keep the model unweakened, preserve the minimized sequence as a regression, and report the bug (and introducing commit if in maintain mode).
   - **Unresolved finding**: Keep it clearly separated from passing regressions until a production fix lands.

## Updating the Verification After Intentional Changes

1. If a production change fixes `F1`–`F4`: run `PLAYBACK_VERIFY_INCLUDE_KNOWN_FINDINGS=1` to confirm the fixed finding(s) now pass, move `seed=1014` back into `BASELINE_SEEDS` (once `F2` is fixed), promote the fixed replays into the always-on baseline tests, and remove them from the Known Findings section.
2. If a change intentionally alters the playback contract: record the old contract wording, the new contract wording, and the commit/ticket/test evidence for the intent before updating `playbackModel.ts`. Keep the bounds and seed coverage at least as strong as before, or explicitly report any reduction.
3. Prove the updated verification against a scratch mutation that breaks the property, revert the scratch mutation, and reconfirm the baseline passes.
4. **Sync commit rule**: Move the sync commit in this file forward only after confirming that `playbackModel.ts`, `playbackModelRunner.tsx`, `playbackModel.test.tsx`, and this skill accurately describe the code at the new commit. Never advance the sync commit to make a stale check look current.
