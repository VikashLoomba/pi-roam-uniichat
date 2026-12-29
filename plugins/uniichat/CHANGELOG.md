## [0.4.0]

### Added

- Added an inline transcript indicator (`HintsEntry` / `HintsRow`, Elanor Disclosure Rail) beneath each turn when zoom
  hints are found and passed to the agent:
  - Persists structured recalled summary lines as a display-only entry (`vikash.uniichat.hints`, no `model` message,
    skipped by the memory indexer, omitted when 0 hints are found).
  - Shows user-friendly role tags (`You` / `Assistant` / `Tool` / `Subagent` / `Agent` / `Plugin`), clean summary lines
    without `<memory-hints>` or `id+n|` wire prefixes, and `#id` message references.
  - Arrives expanded on fresh turns with a hairline countdown rail and auto-collapses into a single scannable line
    after 7 seconds (pausing on hover or keyboard focus with a leave grace period; manual toggle or peek cancels
    auto-collapse; historical turns mount collapsed).
  - Supports click-to-peek on any recalled hint row to lazily inspect the original message (and image count) via
    `Memory.zoom`.

## [0.3.1]

### Changed

- Updated `hinted()` in `hints.ts` to use `expo-pi`'s `<memory-hints>` XML wrapper, bulleted leaf lines, and direct
  `(call unii_zoom({id, n: 1}) to read full details before relying on them)` wording.

## [0.3.0]

### Changed

- Replaced the batched `BATCH = 40` zoom-hints search in `hints.ts` with multi-hop Beam-Zoom ported from `expo-pi`
  (`compactedEndOf`, lossless dyadic cover up to 256 blocks per hop, one classifier call per hop with zero cross-batch
  score distortion, multi-level jumps with no intermediate score floor, informed `has_relevant_memory` leaf gate,
  chronological tie-breaking, and per-model calibrated thresholds: `0.70 / 0.70` for Jev, `0.50 / 0.50` for Gemini
  Decision 2, `0.60 / 0.60` default, with small-context budgeting below 128K).
- On uncompacted sessions (`olderEnd === 0`), runs a single leaf-stage call with the `has_relevant_memory` gate over
  non-whole (`> 512` byte) `+1` lines (with `[previous]` as `recent_tail` on live chat turns and `[]` on standalone
  `Recall.look`), falling back to dyadic block hops if candidates exceed `targetMaxBlocks`.
- Automatically sends `TypeSafe-Danger-Zone-Long-Context: true` on direct `api.typesafe.ai` (`typesafe-system-one`)
  classifier calls to unlock Jev's 262,144-token window without needing a wrapper provider plugin.
- Updated `gemini.ts` to omit empty `true`/`false` `criteria` descriptions on `noul` questions.

## [0.2.0]

### Changed

- Updated for Pi Roam `1.12.0` and published as part of `VikashLoomba/pi-roam-uniichat` with typed contract exports
  (`pi-roam-uniichat/uniichat/contract`).
- Scoped single-flight prompt-cache coordination per worker attempt with abortable waits so hot-swaps and cancellations
  leave no lingering state.
- Stabilized harness extension contributions to avoid redundant updates on unrelated config writes, and switched Google
  provider discovery to `builtInKindOf("google")` with live-state guards.
- Replaced the legacy test suite with an idiomatic 6-tier Pi Roam 1.12 suite covering pure logic, access control,
  harness hooks, real-worker integration, Chromium component tests, and full-page / live hot-swap probes.

### Fixed

- `Recall.look` and `Recall.open` now await `open.ready()` on cold-restarted workers and settle pending summaries before
  running zoom-hint classification.
- Enabling memory no longer records `naming.person` when validation fails (such as while the agent is busy).
- Zoom-hint searches now project across `count` rather than `built`, keeping recent messages visible after `Arrival`
  imports with unbuilt leaves.
- Fixed turn-boundary resolution, summarizer profile/thinking change tracking, and UI panel error/state handling.
- Switching the main chat model now immediately wakes a follow-chat summarizer stuck in `retrying`, `failed`, or
  `unavailable` instead of waiting out retry backoff or requiring a manual "Retry now".

## [0.1.0]

### Added

- UniiChat's memory tree, view, summaries and zoom for a Roam session, with separate chat and summarizer models.
- Memory views, zoom and dates for Roam's subagents, and their reports in the tree.
- `Recall`: the view, hints, originals and silent notes for other plugins' server code.
- A name for the agent, set when a chat is made or in the memory panel, and the person's display name in its prompt.
- Whether zoom hints work, and why not, in the memory panel, and which decision model finds them. Gemini Decision 2 can be
  one, with a Google provider.
- `Arrival`: takes in a chat that began in another app, with its message numbers, summaries, times and images, for other
  plugins' server code.

### Changed

- The end of the memory is marked for the Claude Code (ACP) provider too, which rewinds to it.
- Long messages come in pages of 30,000 characters, cut after a line, as upstream. Messages stored before keep their
  pages and addresses.
- The memory panel no longer waits for the agent's name, and a page still open from before an update keeps working.
- Summaries that start with the same history wait for the first one to write the cache, and no longer cache their task.
- No limits upstream doesn't have: the view isn't sized to the model, a summary ends only after a long silence instead of
  3 minutes in all, and zoom hints, the memory switch and the agent's name have no limit of their own.
- The memory is marked for the prompt cache through the Claude Code provider too, so a new turn reads most of it.
- The agent keeps what Roam tells its agents (docs, tools, mentions, senders, other agents, its place), with the opening
  line saying its own name.
- The view is in `<memory>` tags. A chat's last view is written again when its worker first starts with this version.
- The main chat's view is written into the session after each answer, as the new start of the agent's context, instead of
  being put into each request. The chat is busy until it is written. Pausing goes on from the last view.
- Merge the views exactly as upstream while summaries are still being written: a merge under way goes on with each new
  message, and between messages only a whole one is taken.
- Write each summary with the history up to the first message still without a line, as upstream, never past a gap.
- Wait for summaries the provider rejects, as upstream, instead of going ahead without them.
- Make the main chat's view when a turn starts, as upstream, instead of after the answer before it. The chat is free as soon
  as an answer ends, and the copy kept in the session is written in the background.
- Send the newest 128,000 bytes and 20 images of what was sent before a turn in full, as upstream, and the rest in the
  view, so a very long message no longer fails the turn.
- Enabling memory on an existing idle session imports its prior turns in place, compacts them into an initial view, and
  uses `<memory>` from the very first turn (refusing to enable while the agent is working).
- Updated the main agent prompt to follow the user's preferred workflow and delegate subagents appropriately, and made
  zoom hints inclusive by default for plugin and peer-agent messages (with an exclusion list).
