# Changelog

## [0.2.0]

### Changed

- Updated for Pi Roam `1.12.0` and published as part of `VikashLoomba/pi-roam-uniichat` with typed contract exports
  (`pi-roam-uniichat/routines/contract`).
- Replaced legacy tests with an idiomatic 6-tier Pi Roam 1.12 suite covering schedule math, SQLite migrations and query
  plans, access control, harness tools, server clock firing, Chromium component tests, and live hot-swap probes.

### Fixed

- Enforced session `rename` tick checks for downgraded own-session agents and cleaned up orphaned routine rows if a
  session is deleted during creation.
- Coordinated `Routines.letGo` with in-flight clock fires and drained active clock work on shutdown/hot-swap.
- Hardened IANA time-zone validation (rejecting RFC 9557 datetime strings unsupported by `Intl`), schedule overflow
  guards, and pane UI state handling.

## [0.1.0]

- Routines, once or repeating, from the pane and the agent.
- Repeating by minutes. No limits on number, length, frequency or how long a chat takes to start.
- Other plugins' server code may change a chat's routines.
