# Changelog

## [0.2.0]

### Changed

- Updated for Pi Roam `1.12.0` and published as part of `VikashLoomba/pi-roam-uniichat` with typed contract exports
  (`pi-roam-uniichat/night-shift/contract`).
- Replaced the 500ms polling heuristic for job completion with exact Durable task-graph and submission inspection.
- Replaced legacy tests with an idiomatic 6-tier Pi Roam 1.12 suite covering schedule/report logic, SQLite migrations
  and query plans, access control, harness tools, real-worker job recovery, Chromium component tests, and live hot-swap
  probes.

### Fixed

- Fixed permanent remote `Inbox` hold leak on main-chat workers and serialized `Memory.status` observation.
- Silenced stopped and orphaned work sessions cleanly across restarts and restores by awaiting `open.ready()` and
  draining active runs, queues, and Durable tasks.
- Prevented ghost reports and pings when items are deleted mid-attendance, cleaned up unclosed work sessions on
  `SessionRemoved` and stale authors on `PersonsRemoved`, and honored `rename` ticks for downgraded agents.
- Rejected `image/svg+xml` task image uploads (keeping SVG allowed in reports), fixed indexed SQLite scans, and improved
  pane error and failed-hold rendering.

## [0.1.0]

- The inbox: items by hand or on a schedule, each in its own session, with reports in the pane and in the memory.
- The queue can run every so many minutes. No limits on number, length or how long a step may take.
- `Past`: takes in what an inbox in another app had done, for other plugins' server code, which may change an inbox too.
