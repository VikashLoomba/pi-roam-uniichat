# UniiChat Night Shift

A background inbox for a [UniiChat](../uniichat/README.md) conversation in Pi Roam. Give
it research and tasks; they run at night, or at once if you like, each in a session of its own, and bring back a report.

## Use

Install it beside the UniiChat plugin (a version with its `Recall` interface) and turn UniiChat's memory on. Open a
view's **+** menu in the chat and choose **Night Shift**, or ask the agent ("tonight, compare…").

- **New task:** a prompt, images or both. Optional: a title, another model and thinking level than the chat's, and
  **Tell the chat when it is done**. Paste images into the form or pick files.
- **Schedule:** the whole queue runs every day at 2:00 until you change it: every N minutes, hours, days, weekdays, weeks or
  months, or only by hand. **Run now** starts one item, **Run all queued** every one.
- **Stop** ends an item and all it started at once. **Retry** and **Run again** start it anew, in a new session.
  An item can be edited while it isn't running. Archiving only hides it.
- **Open** shows the report with its images. **Discuss** sends the chat a message that names it.
- **Unread:** the chat's header counts what ended since you last saw the list, the pane's tab the reports not opened yet.

The main chat's agent can do the same with its `night_shift` tools.

## How it works

- **A session of its own:** private, beside the chat's, in a new folder on the machine the chat works on. Its agent has
  the tools any session there has, and may start subagents. It is done when all of them are and it has answered. Then its
  session is archived; its folder stays.
- **The chat's memory, to read:** its first message holds UniiChat's view of the main chat and, with a classifier model
  in the chat's session, zoom hints for the task. `unii_zoom` and `unii_date` open the originals. It can't write to the
  main chat.
- **No questions:** Roam's tools that ask a person are withheld. What was unclear goes under `## Open Questions`, which
  the inbox flags.
- **The report** is its last answer. A first line `[URGENT: reason]` and a line `Summary: …` are read off it. Images it
  shows by file name come with it.
- **Into the memory, silently:** the report is written into the main chat as a message from Night Shift, and UniiChat
  makes a new view. The agent isn't woken. While the chat is busy, this waits for the run to end.
- **Waking the chat:** an urgent report, and one whose item asks for it (also when it failed), is followed by a message
  the agent answers, once the chat is idle.
- **Restarts:** a run goes on where it was. Queue, reports and images are kept on Roam's server.

## Limits

- Roam must be running and the computer awake. A night missed is made up for once.
- No limit on how many items there are or run at once, how long they take or how long their texts are.
- While UniiChat's memory is off, what is due is held, and runs when it is on again.
- If the chat works on another machine, that machine must be reachable when an item starts.
- What is unread counts for the inbox, not per person.
- No system notifications: Roam has none for plugins.
- Editors of the session and its own main agent change the inbox; others in it read it. An item's agent can't add items.
- Deleting an item leaves its archived session and folder, and what the memory already has of it.

## Develop

```sh
npm install --ignore-scripts
npm run format && npm run check && npm test
PI_ROAM_BROWSER_TESTS=1 CHROMIUM_BIN=/path/to/chrome npm run test:page
```

Node 26.15.1 or newer. Run these in the repo's top folder; `npm test -- night-shift` runs this plugin's tests alone.
