# Pi Roam UniiChat

A multi-plugin suite for [Pi Roam](https://pi.dev) bringing [UniiChat](https://github.com/VictorTaelin/UniiChat)'s
zoomable memory tree together with scheduled **Routines** and a background **Night Shift** inbox.

## Plugins included

| Plugin | Manifest name | Summary | Docs |
| --- | --- | --- | --- |
| **UniiChat** | `vikash.uniichat` | One ongoing Roam conversation with a zoomable memory tree, background summarizer, and optional classifier-driven zoom hints. | [plugins/uniichat/README.md](plugins/uniichat/README.md) |
| **UniiChat Routines** | `vikash.uniichat-routines` | Scheduled prompts (one-time or repeating, timezone-aware) that wake a UniiChat conversation from the server clock. | [plugins/routines/README.md](plugins/routines/README.md) |
| **UniiChat Night Shift** | `vikash.uniichat-nightshift` | A background task inbox that runs research and tasks on a schedule or on demand in isolated sessions and files reports into the main chat's memory. | [plugins/night-shift/README.md](plugins/night-shift/README.md) |

## Install

In Pi Roam, open **Plugins → Add plugin** and enter:

```text
git:github.com/VikashLoomba/pi-roam-uniichat
```

Or from a terminal:

```sh
pi-roam plugin install git:github.com/VikashLoomba/pi-roam-uniichat
```

Requires Pi Roam `1.12.0` or newer.

## Using contracts from other plugins

Other Pi Roam plugins can depend on any of these three plugins and import their typed Chord contracts without copying
files.

### 1. Declare the dependencies

In your plugin's `plugin.json`:

```json
{
  "name": "acme.my-plugin",
  "requires": ["vikash.uniichat", "vikash.uniichat-routines", "vikash.uniichat-nightshift"]
}
```

In your repository's `package.json`, add a pinned git dependency:

```json
{
  "dependencies": {
    "pi-roam-uniichat": "github:VikashLoomba/pi-roam-uniichat#v0.3.0"
  }
}
```

### 2. Import contract subpaths

- `pi-roam-uniichat/uniichat/contract` — `Memory`, `Naming`, `Hinting`, `Owner`, `Recall`, `Arrival`, `HomeChat`,
  `UniiApp`, `ViewEntry`, and shared types (`Line`, `Part`, `Picture`, `HintChoice`, `Moved`, `Views`, ...).
- `pi-roam-uniichat/routines/contract` — `Routines`, `RoutineEntry`, and schedule/draft types (`Schedule`, `Routine`,
  `Draft`, `Change`, ...).
- `pi-roam-uniichat/night-shift/contract` — `Inbox`, `Job`, `Past`, `TaskEntry`, `ReportEntry`, `PingEntry`, and
  inbox/item types (`Item`, `Full`, `Shift`, `Ended`, ...).

Example:

```ts
import { Memory, Naming, Recall } from "pi-roam-uniichat/uniichat/contract";
import { Routines } from "pi-roam-uniichat/routines/contract";
import { Inbox, Past } from "pi-roam-uniichat/night-shift/contract";
```

## Develop

Node 26.15.1 or newer.

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

- `npm test` runs all Node unit, store, access, harness, and integration tests (`plugins/*/test/*.test.ts`). Filter by
  plugin or test file with `npm test -- uniichat` or `npm test -- plugins/routines/test/schedule.test.ts`.
- `npm run test:page` runs real-Chromium component tests (`*.test.tsx`) and full-page browser + hot-swap tests
  (`*.page.ts`). Pass `--component` or `--full` to run one tier, and set `CHROMIUM_BIN` if Chrome/Chromium is not on
  `PATH`.
- After changing any `contract.ts`, bump the changed contract's version (or evolve it with `accepts`) and run
  `npm run contracts`: `npm run check` refuses any contract change under an existing version.

## License

Apache-2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

UniiChat is adapted from [VictorTaelin/UniiChat](https://github.com/VictorTaelin/UniiChat) (Copyright 2026 Higher Order
Company, Apache-2.0).
