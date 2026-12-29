# UniiChat Routines

Scheduled prompts for a [UniiChat](../uniichat/README.md) conversation in Pi Roam. A
routine wakes the main chat at a set time, once or repeating. You and the agent can create, list, edit, pause, resume,
delete and run them.

## Use

Install it beside the UniiChat plugin and turn UniiChat's memory on. Open a view's **+** menu in the chat and choose
**Routines**, or ask the agent ("remind me tomorrow at 9", "every weekday at 8:30, summarize…").

- **Once:** at a local date and time. The routine deletes itself after it fires.
- **Repeating:** every N minutes, hours, days, weekdays, weeks or months at a local time, counted from its first day. A month
  without that day takes its last one.
- **Run now** sends it at once and leaves its schedule as it is, also for a single one.

## How it works

- The schedule and its clock live on Roam's server, so a chat nobody has open can stop as usual and is started when a
  routine is due.
- The prompt comes as a message from the Routines plugin, headed with the routine's name, its schedule and when it was
  due. UniiChat's memory keeps it as `plugin: [Routines] …`, not as your words.
- **Busy chat:** it waits for the run to end, and stays queued if you press Stop. A routine set to join the run is read
  at the agent's next step instead.
- **Zoom hints:** with a classifier model in the session, UniiChat looks for what a routine needs in the memory, as for
  your own messages. That takes the UniiChat version that knows this plugin. A routine that joins a run gets none, nor
  does one queued behind another message.
- **Never twice:** each firing has a fixed id, so one tried again after a crash adds no second message.
- **Local time:** each routine has a time zone. 09:00 stays 09:00 when daylight saving changes. A time the clock skips
  comes as much later as it skips; one that comes twice counts the first time.

## Limits

- Roam must be running and the computer awake. What was missed comes **once**, marked late, however many times it was
  due.
- While UniiChat's memory is off, what is due is held, and comes when it is on again. An archived session's comes once it
  is restored and opened.
- A send that fails is tried again as UniiChat retries a summary: after 2, 4, 8… seconds, then a minute, without end.
- No limit on how many routines there are, how long their texts are, how often they fire or how long a chat may take to
  start. A frequent routine in a busy chat queues one message for each time it was due.
- Roam has no time zone per person. The pane uses the browser's; the agent's default is the newest routine's, else this
  computer's.
- Only the session's Editors and its own main agent change routines. Others in the session see them.
- A message already queued isn't taken back by deleting its routine.

## Develop

```sh
npm install --ignore-scripts
npm run format && npm run check && npm test
PI_ROAM_BROWSER_TESTS=1 CHROMIUM_BIN=/path/to/chrome npm run test:page
```

Node 26.15.1 or newer. Run these in the repo's top folder; `npm test -- routines` runs this plugin's tests alone.
