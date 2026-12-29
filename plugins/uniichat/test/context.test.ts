// Pure unit tests for UniiChat's context projection (`context.ts`), prompt rewriting (`prompts.ts`), Anthropic prompt
// cache marking (`cache.ts`), display name validation (`name.ts`), and message catalog (`messages.ts`).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { obj } from "@earendil-works/pi-roam/v1";
import { conversationKey, type InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	type AssistantMessage,
	type ConversationId,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type Message,
	type SystemMessage,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-roam/v1/worker";
import { limits, markHistory } from "../cache.ts";
import { baseline, chat, cuts, isView, ordered, paged, pageOf, request, rest, sources, turn } from "../context.ts";
import { messages } from "../messages.ts";
import { cleanAgentName } from "../name.ts";
import { atWork, introduced, MASTER, named, over, roamIdentity, SUB, task } from "../prompts.ts";
import { CAP, NODE } from "../tree.ts";

const userMsg = (content: UserMessage["content"], timestamp = 100): UserMessage => ({
	role: "user",
	content,
	timestamp,
});

const toolResult = (toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: [{ type: "text", text }],
	isError,
	timestamp: 200,
});

const personAuthor: InputAuthor = { kind: "person", person: ids.person("u1"), name: "Vikash" };
const subagentAuthor = (outcome: "answered" | "stopped"): InputAuthor => ({
	kind: "subagent",
	conversation: conversationKey(1 as ConversationId),
	name: "Researcher",
	outcome,
});

describe("sources and sender labelling", () => {
	it("strips Roam's leading sender block on authored user messages and labels each sender kind", () => {
		const personMsg = userMsg([
			{ type: "text", text: "<sender kind='person'/>" },
			{ type: "text", text: "Hello there" },
		]);
		assert.deepEqual(sources(personMsg, personAuthor), ["user: Hello there"]);
		assert.deepEqual(sources(personMsg, subagentAuthor("answered")), ["work: [Researcher] Hello there"]);
		assert.deepEqual(sources(personMsg, subagentAuthor("stopped")), ["work: [Researcher] (stopped) Hello there"]);
		assert.deepEqual(sources(personMsg, { kind: "plugin", plugin: ids.plugin("vikash.routines"), name: "Cron" }), [
			"plugin: [Cron] Hello there",
		]);
		assert.deepEqual(sources(personMsg, { kind: "agent", session: ids.session("s2"), name: "Peer" }), [
			"agent: [Peer] Hello there",
		]);
	});

	it("separates assistant text and tool calls, hides thinking/system, and tags abnormal stop reasons", () => {
		const sys: SystemMessage = { role: "system", content: "sys", timestamp: 1 };
		assert.deepEqual(sources(sys), []);
		const assistant: AssistantMessage = {
			...fauxAssistantMessage([
				{ type: "thinking", thinking: "secret thought" },
				fauxText("Checking"),
				fauxToolCall("read", { path: "a.ts" }, { id: "c1" }),
			]),
			stopReason: "aborted",
		};
		assert.deepEqual(sources(assistant), ["assistant: Checking", 'tool: read {"path":"a.ts"} [cut off: aborted]']);
	});

	it("formats tool results with failure markers, images, and repairs lone surrogates", () => {
		assert.deepEqual(sources(toolResult("c1", "bash", "exit 1", true)), ["echo (bash, failed): exit 1"]);
		const withImage = userMsg([
			{ type: "text", text: "see \uD800" },
			{ type: "image", data: "AA==", mimeType: "image/png" },
		]);
		assert.deepEqual(sources(withImage), ["user: see \uFFFD\n[image image/png]"]);
	});
});

describe("cuts, pageOf, paged, and rest", () => {
	it("preserves page boundaries across cuts/pageOf and prefixes continuations", () => {
		const long = `${"a".repeat(CAP - 2)}\n${"b".repeat(10)}`;
		const msg = userMsg(long);
		const [spans] = cuts(msg);
		assert.equal(spans!.length, 2);
		assert.equal(pageOf(msg, undefined, 0, spans![0]!), `user: ${"a".repeat(CAP - 2)}\n`);
		assert.equal(pageOf(msg, undefined, 0, spans![1]!), `user: [continued] ${"b".repeat(10)}`);
		assert.equal(paged(msg)[0]![0], `user: ${"a".repeat(24_000 - "user: ".length)}`);
	});

	it("slices user text from start in rest() while keeping the sender block and images", () => {
		const msg = userMsg([
			{ type: "text", text: "<sender/>" },
			{ type: "text", text: "abcdef" },
			{ type: "image", data: "AA==", mimeType: "image/png" },
		]);
		assert.equal(rest(msg, personAuthor, 0), msg);
		assert.deepEqual(rest(msg, personAuthor, 2), {
			...msg,
			content: [
				{ type: "text", text: "<sender/>" },
				{ type: "text", text: "cdef\n[image image/png]" },
				{ type: "image", data: "AA==", mimeType: "image/png" },
			],
		});
	});
});

describe("ordered tool-round pairing", () => {
	it("places each tool result right after its matching call even when results finish out of order", () => {
		const callMsg = fauxAssistantMessage(
			[fauxToolCall("read", { p: 1 }, { id: "c1" }), fauxToolCall("read", { p: 2 }, { id: "c2" })],
			{ stopReason: "toolUse" },
		);
		const entries = [
			{ id: 1, model: [callMsg] },
			{ id: 2, model: [toolResult("c2", "read", "two")] },
			{ id: 3, model: [toolResult("c1", "read", "one")] },
		];
		const { found, read } = ordered(entries, () => false);
		assert.equal(read, 3);
		assert.deepEqual(
			found.map(({ message, part }) => sources(message)[part]),
			['tool: read {"p":1}', "echo (read): one", 'tool: read {"p":2}', "echo (read): two"],
		);
	});

	it("holds back an unfinished tool round until over() permits flushing it", () => {
		const entries = [
			{ id: 1, model: [userMsg("hi")] },
			{ id: 2, model: [fauxAssistantMessage([fauxToolCall("bash", {}, { id: "c1" })], { stopReason: "toolUse" })] },
		];
		assert.equal(ordered(entries, () => false).read, 1);
		assert.equal(ordered(entries, () => true).read, 2);
	});

	it("does not wait on calls from an aborted assistant answer", () => {
		const aborted = {
			...fauxAssistantMessage([fauxToolCall("bash", {}, { id: "c1" })]),
			stopReason: "aborted" as const,
		};
		const { found, read } = ordered([{ id: 1, model: [aborted] }], () => false);
		assert.equal(read, 1);
		assert.equal(found.length, 1);
	});
});

describe("baseline, turn, chat, isView, and request", () => {
	it("replays system sections and tool deltas with identity placed first", () => {
		const msgs: Message[] = [
			{
				role: "system",
				content: "base",
				sections: { tools: "v1", drop: "gone" },
				toolsAdded: [{ name: "a", description: "", parameters: obj({}) }],
				timestamp: 10,
			},
			{
				role: "system",
				content: "more",
				sections: { drop: null, identity: "<identity>custom</identity>" },
				toolsRemoved: [{ name: "a" }],
				toolsAdded: [{ name: "b", description: "", parameters: obj({}) }],
				timestamp: 20,
			},
			userMsg("hello", 30),
			{ role: "system", content: "late", timestamp: 40 },
		];
		const base = baseline(msgs.slice(0, 2), "fallback");
		assert.deepEqual(Object.keys(base.sections ?? {}), ["identity", "tools"]);
		assert.equal(base.sections?.identity, "<identity>custom</identity>");
		assert.deepEqual(
			base.toolsAdded?.map((t) => t.name),
			["b"],
		);
		assert.deepEqual(
			turn(msgs, 2).map((m) => m.role),
			["user", "system"],
		);
	});

	it("distinguishes view messages from ordinary user messages and omits empty views in request()", () => {
		const view = chat([{ id: 0, n: 1, text: "user: hi" }], 50);
		assert.equal(isView(view), true);
		assert.equal(isView(userMsg("hi")), false);
		const sys = baseline([], "prompt");
		assert.equal(request(sys, [], [userMsg("q")]).length, 2);
		assert.equal(request(sys, [{ id: 0, n: 1, text: "x" }], [userMsg("q")]).length, 3);
	});
});

describe("prompts, cache, name, and messages", () => {
	it("rewrites Unii only on word boundaries and round-trips Roam's identity with introduced/roamIdentity", () => {
		assert.ok(named(MASTER, "Nova").includes("You are Nova,"));
		assert.ok(named(MASTER, "Nova").includes("unii_zoom"));
		assert.ok(named(SUB, "Nova").includes("subagent of Nova"));
		const roam = "You are Pi, the agent of Pi Roam, a platform.";
		const wrapped = introduced(roam, "Nova", "Vikash");
		assert.ok(wrapped.startsWith("You are **Nova**, the primary agent for Vikash. Pi Roam is a platform."));
		assert.equal(roamIdentity(wrapped), roam);
		assert.equal(roamIdentity(introduced("Custom opening.", "Nova", null)), "Custom opening.");
		assert.equal(atWork([]), "Agents at work now: none.\n\n");
		assert.equal(atWork(["A", "B"]), "Agents at work now: A, B.\n\n");
		assert.match(task({ id: 2, n: 1 }), /compress message 2/);
		assert.match(task({ id: 0, n: 4 }), /merge lines 0\+2 and 2\+2/);
		assert.match(over("x".repeat(NODE + 10)), /LIMIT/);
	});

	it("marks the last complete memory block for Anthropic APIs while honoring the 4-breakpoint cap", () => {
		assert.deepEqual(limits("anthropic-messages"), { idle: 300_000, ttl: 300_000 });
		assert.deepEqual(limits("openai-responses"), { idle: 1_200_000, ttl: 1_800_000 });
		const payload = {
			system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "<memory>\n" },
						{ type: "text", text: "0+1|a\n1+1|b\n2+1|c\n3+1|d\n" },
						{ type: "text", text: "</memory>\n" },
					],
				},
				{ role: "user", content: [{ type: "text", text: "tail", cache_control: { type: "ephemeral" } }] },
			],
		};
		assert.equal(markHistory("openai-responses", payload), undefined);
		const marked = markHistory("anthropic-messages", payload) as typeof payload;
		assert.deepEqual((marked.messages[0]!.content[1] as { cache_control?: unknown }).cache_control, {
			type: "ephemeral",
		});
		const once = markHistory("anthropic-messages", payload, true) as typeof payload;
		assert.equal((once.messages[1]!.content[0] as { cache_control?: unknown }).cache_control, undefined);
		assert.ok(
			markHistory("claude-code-stream-json", payload) !== undefined,
			"relays through claude-code-stream-json",
		);
		const fourMarks = {
			...payload,
			system: [
				{ type: "text", text: "a", cache_control: { type: "ephemeral" } },
				{ type: "text", text: "b", cache_control: { type: "ephemeral" } },
				{ type: "text", text: "c", cache_control: { type: "ephemeral" } },
			],
		};
		assert.equal(
			markHistory("anthropic-messages", fourMarks, false),
			undefined,
			"respects 4-breakpoint cap when !once",
		);
	});

	it("validates agent display names and formats parameterized message catalog entries", () => {
		assert.equal(cleanAgentName("  Nova   Prime "), "Nova Prime");
		assert.equal(cleanAgentName("   "), undefined);
		for (const bad of ["a<b", "a>b", "a*b", "a`b"]) assert.equal(cleanAgentName(bad), undefined);
		const t = messages.in(undefined);
		assert.equal(t("progress", 2, 5), "2 of 5 pages");
		assert.equal(t("stats", 3, "1.5"), "3 summary calls · 1.5 KB view");
		assert.equal(t("hintsAuto", "M"), "Automatic · M");
		assert.equal(t("hintsReady", "M"), "Ready · M");
		assert.equal(t("hintsOn", "M"), "On · M");
		assert.equal(t("hintsFailed", "M"), "Not working · M");
		assert.equal(t("hintsFailed", ""), "Not working");
		assert.equal(t("images", 2), "2 image(s) in the transcript");
	});
});
