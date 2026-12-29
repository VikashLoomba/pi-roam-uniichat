// Server facet for `vikash.test-provider`: stores each provider thing's `{ url, tag, classifiers }` in SQLite
// and keeps zero state in server memory so kept-server reuse works cleanly across cases.
// roam-test: keeps no state
import {
	bool,
	constant,
	defineFacet,
	invalid,
	json,
	method,
	obj,
	str,
	ThingId,
	type Tx,
} from "@earendil-works/pi-roam/v1";
import { DEFAULT_PROMPT_CACHE, type ModelsRefreshedAt, PromptCache } from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	ModelDefinitions,
	ModelRows,
	modelInfo,
	modelRows,
	setPromptCache,
} from "@earendil-works/pi-roam/v1/server/providers";
import {
	TAG_ENV,
	TEST_HTTP_CLASSIFIER,
	TEST_HTTP_MODELS,
	TEST_HTTP_PROVIDER_TYPE,
	TEST_TYPESAFE_CLASSIFIER,
	TestHttpProvider,
	testProviderPlugin,
	URL_ENV,
} from "./contract.ts";

const Config = obj({ url: str(), tag: str(), classifiers: bool(), typesafe: bool() });

const Configs = testProviderPlugin.table("configs", {
	version: 1,
	columns: { thing: ThingId, config: json(Config, { version: 1 }) },
	key: ["thing"],
});

const ConfigStore = testProviderPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		put: method(obj({ thing: ThingId, config: Config })),
		get: method(obj({ thing: ThingId }), Config),
		remove: method(obj({ thing: ThingId })),
	},
});

const PromptCacheValue = testProviderPlugin.thingValue(TestHttpProvider, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

const Rows = testProviderPlugin.local("model-rows", { version: 1, params: {}, members: { rows: ModelRows } });
const INFOS = TEST_HTTP_MODELS.map(modelInfo);
const CLASSIFIER_TYPED = [
	{
		type: TEST_HTTP_CLASSIFIER.type,
		model: TEST_HTTP_CLASSIFIER.id,
		name: TEST_HTTP_CLASSIFIER.name,
		input: TEST_HTTP_CLASSIFIER.input,
	},
];
const TYPESAFE_TYPED = [
	{
		type: TEST_TYPESAFE_CLASSIFIER.type,
		model: TEST_TYPESAFE_CLASSIFIER.id,
		name: TEST_TYPESAFE_CLASSIFIER.name,
		input: TEST_TYPESAFE_CLASSIFIER.input,
	},
];
const FALLBACK = { url: "", tag: "", classifiers: false, typesafe: false };

export default defineFacet((host, self) => {
	host.serve(Rows, (_params, object) => ({ rows: modelRows(object, constant(INFOS)) }));
	host.serve(ConfigStore, (_params, object) => {
		const table = object.table(Configs);
		const read = (thing: ThingId, tx: Tx) => tx.get(table, { thing });
		return {
			put: ({ thing, config }, ctx) =>
				object.tx(async (tx) => {
					tx.put(table, { thing, config });
					return null;
				}, ctx),
			get: ({ thing }, ctx) => object.tx(async (tx) => (await read(thing, tx))?.config ?? FALLBACK, ctx),
			remove: ({ thing }, ctx) =>
				object.tx(async (tx) => {
					tx.delete(table, { thing });
					return null;
				}, ctx),
		};
	});
	thingServer(host, TestHttpProvider, {
		values: [PromptCacheValue],
		implement: ({ thing, self: object }) => {
			const store = object.get(ConfigStore, {});
			const promptCache = PromptCacheValue.at(object, thing);
			return {
				info: constant({
					providerType: TEST_HTTP_PROVIDER_TYPE,
					providerName: "Test HTTP",
					method: "api_key" as const,
					status: "signedIn" as const,
					catalog: { kind: "listed" as const },
				}),
				models: object.list("models", object.get(Rows, {}).rows).value,
				authorize: async (_args, ctx) => {
					const config = await store.get({ thing }, ctx);
					return {
						auth: { apiKey: "test" },
						env: { [URL_ENV]: config.url, [TAG_ENV]: config.tag },
					};
				},
				signInAgain: async () => {
					throw invalid("args", "vikash.test-provider: nothing to sign in to");
				},
				modelsRefreshedAt: constant<ModelsRefreshedAt>({ kind: "none" }),
				refreshModels: async () => {
					throw invalid("args", "vikash.test-provider: nothing to refresh");
				},
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
		making: async ({ thing, input }, ctx) => {
			await (await ctx.get(ConfigStore, {})).put(
				{
					thing,
					config: {
						url: input.url,
						tag: input.tag,
						classifiers: input.classifiers ?? false,
						typesafe: input.typesafe ?? false,
					},
				},
				ctx,
			);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(ConfigStore, {})).remove({ thing }, ctx);
		},
	});
	self.contribute(ModelDefinitions, [
		{
			kind: TestHttpProvider.name,
			definition: async (thing, model, ctx) => {
				const chat = TEST_HTTP_MODELS.find(({ id }) => id === model);
				if (chat) return chat;
				const config = await (await ctx.get(ConfigStore, {})).get({ thing }, ctx);
				if (model === TEST_HTTP_CLASSIFIER.id) return config.classifiers ? TEST_HTTP_CLASSIFIER : undefined;
				if (model === TEST_TYPESAFE_CLASSIFIER.id) return config.typesafe ? TEST_TYPESAFE_CLASSIFIER : undefined;
				return undefined;
			},
			typed: async (thing, ctx) => {
				const config = await (await ctx.get(ConfigStore, {})).get({ thing }, ctx);
				return [...(config.typesafe ? TYPESAFE_TYPED : []), ...(config.classifiers ? CLASSIFIER_TYPED : [])];
			},
		},
	]);
});
