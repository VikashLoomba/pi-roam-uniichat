# UniiChat

One ongoing Roam conversation with a zoomable memory tree and a background summarizer of your choice.
Adapted from [VictorTaelin/UniiChat](https://github.com/VictorTaelin/UniiChat), revision `0500bf6`.

## Use it

1. Open **UniiChat**, name the agent ("Unii" unless you change it), choose a chat model and a summarizer, and select **Start private chat**. Both pickers list the
   models of the providers you set up in Roam. "Use the chat model" makes the summarizer follow the chat's model.
2. Chat as usual. **Memory** opens the panel with the tree: open a line for its two halves, down to the original.
3. To use it in a session you already have, wait for the agent to be idle, then choose **UniiChat memory** in that
   session's `+` menu and enable it. Existing turns are imported into the memory tree in place.

Change the agent's name and the summarizer in the panel at any time; lines already written stay as they are, also with
the name of then. Pausing keeps the tree
and returns the agent to Roam's normal context, which goes on from the last view: the messages before it stay in the
transcript, but the agent doesn't get them back.

## How it works

- Every message, tool call and result is a source in the tree. Each line has at most 512 bytes: short sources are kept
  as they are, longer ones are summarized. Older lines merge in pairs once the view passes 128,000 bytes.
- As upstream, each turn is sent a view of the whole chat before it, made when its first message is in and the summaries of
  all before it are written, then every message of the turn in full. The view stays the same for the whole turn.
- Also as upstream, of what you sent before the turn the newest 128,000 bytes and 20 images go in full. What is before that,
  also the start of one long message, is in the view, where the agent can open it.
- So the chat is free as soon as an answer ends, and a message sent before the summaries are done waits for them, also
  while the provider rejects them: they are asked for again every minute, as upstream does, and the memory panel says why.
  Stop ends that turn; the next one waits again.
- After each run a copy of the view is kept in the session as the new start of the agent's context, so what Roam loads stays
  small. The agent isn't sent that copy, unless the memory is paused. The transcript keeps all messages and doesn't show
  the copies, but each one is stored (up to 128,000 bytes a turn).
- Enabling memory on an existing idle session imports its prior turns into the tree and writes an initial view once
  they finish summarizing; any message sent meanwhile waits for the import so the first turn already uses `<memory>`.
- While UniiChat is on, Roam doesn't compact the main chat or its subagents by itself. A turn that outgrows the model
  ends with the provider's error; send another message to go on, with the failed turn in the new view. Compacting by
  hand changes nothing for the agent, as each turn gets its view.
- A subagent's own history is always sent whole. One that outgrows its model reports the failure, and fails again if it
  is messaged again, so the agent should start a new one.
- The agent opens lines with `unii_zoom` and reads times with `unii_date`.
- While UniiChat is on, the agent has the name you gave it, not Pi: Roam's text on what the agent is starts "You are
  **Unii**, the primary agent for you.", with the Roam display name of the person who turned the memory on (for
  a memory from before names, this Roam's owner), and UniiChat's prompt follows it. A changed display name reaches the
  agent when the session's worker next starts. All else Roam tells its agents stays: its docs, tools and mentions, where
  the session is, who sent a message, and what you added (AGENTS.md files, instructions, skills, MCP servers, plugins).
- A subagent gets UniiChat's prompt for subagents instead of Roam's text on what the agent is and who sent a message.
- Roam's own history search, history read and handoff are withdrawn from both, so zoom is the only way into the past.
  Pausing brings all of it back.
- The view is in `<memory>` tags: Roam uses `<chat>` for what people said to each other.
- Each turn tells the agent which subagents are at work. A subagent can't message or list agents: its final reply is
  its report. It always starts from the view and its task, so spawn takes no `context`, `wait`, `once` or `schema`, and
  send no `wait`.
- Roam's subagents get a view of the main chat when a run starts, and a new one when they are messaged again while idle.
  Their own messages stay out of the main tree; their reports enter it as `work: [Name]`.
- When the agent calls several tools at once, the memory holds each result right after its call, as upstream does. A
  round enters it once all its results are there. Rounds stored by earlier versions keep their order.
- Messages from another session's agent enter the memory as `agent: [Name]` and a plugin's as `plugin: [Name]`, so they
  don't read as your words. Lines written by earlier versions stay as they are.
- **Zoom hints:** if the session has a classifier (decision) model, such as TypeSafe's Jev or Gemini Decision 2, each
  message a person sends comes with the addresses of up to 5 earlier messages likely to hold what it needs. Once the
  chat has compacted history, multi-hop Beam-Zoom scores a uniform dyadic cover (up to 256 blocks per hop, with the
  uncompacted tail as context) in one request per hop down to candidate messages, gated by `has_relevant_memory` with
  per-model calibrated thresholds (and enabling direct TypeSafe's 262K long-context header automatically). Before the
  first compaction, a single leaf-stage call scores summarized (`> 512` byte) messages. Most messages that need nothing
  from the past get no hints. The agent sees them before the message and decides what to zoom; they stay out of the
  memory tree, while a display-only inline indicator beneath the turn shows the clean recalled summary lines (without
  the prompt prefix), auto-collapses into a single line after 7 seconds (pausing on hover/focus), can be expanded or
  collapsed at any time, and lets you click any line to peek the original message. Without a classifier, or if it
  fails, the message goes on without hints; the panel says which, and why it failed. Messages sent while the agent
  works get none, nor do subagents. Messages from plugins and other sessions' agents get hints by default like a
  person's message.
- **The decision model** is picked in the memory panel, from the providers this session can use: any classifier they
  offer, and Gemini Decision 2 with a Google provider's own key. **Automatic** takes the nearest provider's first
  classifier, never Google's; **Off** asks none. Without such a provider there is nothing to pick. The picked model's
  provider gets the messages and the summary lines.
- A subagent's start waits for the summaries of earlier chat messages too.
- If a provider is busy, drops the connection or breaks off, only the affected line waits: up to 8 tries, after
  `retry-after` or 2, 4, 8… seconds, then a minute before starting over. The next view waits for it too.
- If a provider rejects a request (a bad key, no credit, a bad request), the panel shows it and it is asked again every
  minute. The next turn waits for it. **Retry now** or another model asks at once, and pausing the memory goes on without.
- A missing model or a storage error stops summaries until you select **Retry now** or change the model.
- If the summarizer refuses a text or its answer is cut off, the line holds its shortest earlier try, else the start of
  the original.

## For other plugins

A plugin's server code can use `Recall` (from `contract.ts`) while a chat's memory is on: `look` gives the
view and the zoom hints for a text, `open` a line or a message with its images, and `note` puts a message into the chat
and its memory without a reply, or answers false while the chat is busy. People and agents can't reach it.

## Privacy and cost

The summarizer receives chat history, including tool output, through your Roam provider. A long source takes a model
call and so does nearly every merge. Everyone who can read the session can read its memory.

A classifier model, if the session has one, receives each message you send and the summaries, a few requests a message.
Their usage counts to the session.

## Differences from upstream

Left out on purpose, as Roam provides them or they don't apply to a plugin: accounts, billing, the web server, the
terminal and iOS clients.

- **Tools and devices** are Roam's, not upstream's, and so are subagents: they are started and messaged with Roam's
  tools and named by the agent.
- **Models** are any your Roam providers offer.
- **Zoom hints** and **the agent's name** are this plugin's own.
- **Prompts** are upstream's, changed only for Roam's tool names and messages, and without devices, computer tasks and
  imports. The view's tag is `<memory>`, not `<chat>`, and Roam's own prompt stays around them.
- **Messages sent while the agent works** reach the running turn in full, as Roam delivers them; upstream keeps ones too
  long for the next turn. More than 20 images in one message all go in full.
- **Memory belongs to a session** and is off until enabled. The UniiChat app opens one session per person.
- **History from other apps** comes in through `Arrival`, for other plugins' server code: into a
  new memory, with its numbers, summaries, times and images.
- **Prompt cache:** the history prefix is marked for models on the Anthropic Messages API (and providers relaying
  `claude-code-stream-json`); others depend on their provider's automatic caching. As upstream, of summaries that start
  with the same history one writes the cache and the others wait for its response to begin, and their own text isn't
  cached.
- **Limits** are upstream's: a view of up to 128,000 bytes whatever the model, so small context windows won't do (as a
  rule, use 128k tokens or more), and a summary request ends only after 5 minutes without a word (20 for models not on
  Anthropic's API). A long original comes in upstream's pages of 30,000
  characters. One stored before that keeps its pages of 24,000 bytes: later messages are numbered after them, and
  summaries name those numbers.

## What the tests cover

Tests use scripted providers on a real Roam server and browser page. No test calls a real model, so summary quality,
cost and cache reads are unmeasured. Whole chats check that a long turn only ever adds to its requests (over a retry, a
restart, a message sent meanwhile and finished summaries), that Roam doesn't compact the main chat or a subagent by itself, that a turn too
long for the model ends and the next one works, that a turn waits for the lines before it (also over a restart) while the chat is free after an answer, that a chat
from before views were written gets one, and that the prompt and the withdrawn tools follow the switch, for the
main chat and a subagent.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```
