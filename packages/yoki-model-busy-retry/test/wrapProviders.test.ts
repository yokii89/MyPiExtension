import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createBusyRetryPlanner } from "../policy.ts";
import type { ProviderStreamSimple } from "../retryStream.ts";
import { installBusyRetryWrapping } from "../wrapProviders.ts";
import { collect, eventTypes, QUEUED_ERROR, rejectedStream, streamArgs, textStream } from "./support.ts";

interface FakeProvider {
	api?: string;
	streamSimple?: ProviderStreamSimple;
}

interface Registration {
	providerId: string;
	api?: string;
	streamSimple?: ProviderStreamSimple;
}

function makeRegistry(providers: Record<string, FakeProvider>, builtinStream?: ProviderStreamSimple) {
	const registrations: Registration[] = [];
	const deps = {
		registry: {
			getProvider: () => (builtinStream ? { streamSimple: builtinStream } : undefined),
			getRegisteredProviderIds: () => Object.keys(providers),
			getRegisteredProviderConfig: (providerId: string) => providers[providerId],
		},
		register: (providerId: string, config: Omit<Registration, "providerId">) => {
			registrations.push({ providerId, ...config });
			// Pi merges a re-registration over the previous one.
			providers[providerId] = { ...providers[providerId], ...config };
		},
		plan: (attempt: number) => ({ attempt, delayMs: 0, mode: "honor", trimmed: false }),
		onWait: undefined,
	} as unknown as Parameters<typeof installBusyRetryWrapping>[0];
	return { deps, registrations };
}

function qoderProviders(): Record<string, FakeProvider> {
	return {
		qoder: { api: "qoder-api", streamSimple: (() => textStream()) as ProviderStreamSimple },
		"qoder-cn": { api: "qoder-api", streamSimple: (() => textStream()) as ProviderStreamSimple },
		unrelated: { api: "openai-completions", streamSimple: (() => textStream()) as ProviderStreamSimple },
		modelsWithoutStream: { api: "qoder-api" },
		streamWithoutApi: { streamSimple: (() => textStream()) as ProviderStreamSimple },
	};
}

describe("installBusyRetryWrapping", () => {
	it("wraps every provider that reports a queued model, and only those", () => {
		const { deps, registrations } = makeRegistry(qoderProviders());

		expect(installBusyRetryWrapping(deps)).toEqual(["qoder", "qoder-cn"]);
		expect(registrations.map((entry) => entry.providerId)).toEqual(["qoder", "qoder-cn"]);
	});

	it("wraps NewAPI's built-in stream once and follows the selected model's API", async () => {
		const model = { ...streamArgs[0], provider: "newapi", api: "openai-responses" };
		const calls: string[] = [];
		const { deps, registrations } = makeRegistry({ newapi: { api: "openai-completions" } }, (request) => {
			calls.push(request.api);
			if (calls.length === 1) return rejectedStream("403: Too many concurrent requests");
			if (calls.length === 2) return textStream("served");
			if (calls.length === 3) return rejectedStream("403: Forbidden");
			throw new Error("unexpected retry after a permission denial");
		});
		expect(installBusyRetryWrapping({ ...deps, model })).toEqual(["newapi"]);
		expect(installBusyRetryWrapping({ ...deps, model })).toEqual([]);
		expect(registrations[0]?.api).toBe("openai-responses");
		const wrapped = registrations[0]?.streamSimple;
		if (!wrapped) throw new Error("expected newapi to be registered");
		const { message } = await collect(wrapped(model, streamArgs[1], undefined));
		expect(calls).toEqual(["openai-responses", "openai-responses"]);
		expect(message.stopReason).toBe("stop");

		const next = { ...model, api: "openai-completions" };
		expect(installBusyRetryWrapping({ ...deps, model: next })).toEqual(["newapi"]);
		expect(registrations[1]?.api).toBe("openai-completions");
		expect(registrations[1]?.streamSimple).toBe(wrapped);
		const denied = await collect(wrapped(next, streamArgs[1], undefined));
		expect(denied.message.errorMessage).toBe("403: Forbidden");
		expect(calls).toEqual(["openai-responses", "openai-responses", "openai-completions"]);
	});

	it.each([
		["newapi", "openai-responses"],
		["newapi", "openai-completions"],
		["qoder-cn", "qoder-api"],
	])("uses the same backoff for %s on %s", async (provider, api) => {
		const model = { ...streamArgs[0], provider, api };
		const failures = [
			"500 Internal Server Error",
			"503 Service Unavailable",
			"429 Too Many Requests, Retry-After: 12",
		];
		const delegate = () => {
			const failure = failures.shift();
			return failure ? rejectedStream(failure) : textStream("served");
		};
		const { deps, registrations } = makeRegistry(
			{ [provider]: { api, streamSimple: provider === "newapi" ? undefined : delegate } },
			delegate,
		);
		const waits: number[] = [];
		installBusyRetryWrapping({
			...deps,
			model,
			plan: createBusyRetryPlanner().plan,
			onWait: ({ delayMs }) => waits.push(delayMs),
		});
		const wrapped = registrations[0]?.streamSimple;
		if (!wrapped) throw new Error(`expected ${provider} to be registered`);

		vi.useFakeTimers();
		try {
			const result = collect(wrapped(model, streamArgs[1], undefined));
			await vi.runAllTimersAsync();
			const { events, message } = await result;
			expect(waits).toEqual([30_000, 60_000, 12_000]);
			expect(eventTypes(events)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
			expect(message.content).toEqual([{ type: "text", text: "served" }]);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["newapi API error (500): Internal Server Error", true],
		["newapi API error (502): Bad Gateway", true],
		["newapi API error (503): Service Unavailable", true],
		["newapi API error (504): Gateway Timeout", true],
		["fetch failed", true],
		["upstream_error: Upstream request failed", true],
		["模型调用失败 upstream_error: Upstream request failed", true],
		["newapi API error (502): Upstream request failed", true],
		["upstream_error: Service unavailable", true],
		["upstream_error: invalid API key", false],
		["newapi API error (401): Upstream request failed", false],
		["upstream_error: Upstream request failed (insufficient_quota)", false],
		["newapi API error (403): Upstream request failed: Forbidden", false],
		["newapi API error (500): insufficient_quota", false],
		["newapi API error (500): context_length_exceeded", false],
	])("applies the shared retry rules to NewAPI errors like %s", async (errorMessage, shouldRetry) => {
		const model = { ...streamArgs[0], provider: "newapi", api: "openai-responses" };
		let attempts = 0;
		const { deps, registrations } = makeRegistry({ newapi: { api: model.api } }, () => {
			attempts += 1;
			return attempts === 1 ? rejectedStream(errorMessage) : textStream("served");
		});
		installBusyRetryWrapping({ ...deps, model });
		const wrapped = registrations[0]?.streamSimple;
		if (!wrapped) throw new Error("expected newapi to be registered");
		const { events, message } = await collect(wrapped(model, streamArgs[1], undefined));

		expect(attempts).toBe(shouldRetry ? 2 : 1);
		expect(eventTypes(events)).toEqual(
			shouldRetry ? ["start", "text_start", "text_delta", "text_end", "done"] : ["start", "error"],
		);
		expect(message.errorMessage).toBe(shouldRetry ? undefined : errorMessage);
	});

	it("wraps NewAPI's custom delegate without changing other OpenAI-compatible providers", () => {
		const { deps } = makeRegistry({
			newapi: { api: "openai-completions", streamSimple: () => textStream() },
			other: { api: "openai-completions", streamSimple: () => textStream() },
		});
		expect(installBusyRetryWrapping(deps)).toEqual(["newapi"]);
	});

	it("re-registers with the provider's own api, which Pi requires beside streamSimple", () => {
		const { deps, registrations } = makeRegistry(qoderProviders());
		installBusyRetryWrapping(deps);

		expect(registrations.map((entry) => entry.api)).toEqual(["qoder-api", "qoder-api"]);
		expect(registrations.every((entry) => typeof entry.streamSimple === "function")).toBe(true);
	});

	it("is a no-op once its wrapper is the registered implementation", () => {
		const { deps, registrations } = makeRegistry(qoderProviders());
		installBusyRetryWrapping(deps);

		expect(installBusyRetryWrapping(deps)).toEqual([]);
		expect(registrations).toHaveLength(2);
	});

	it("re-wraps when the provider hands back its original implementation", () => {
		const providers = qoderProviders();
		const { deps } = makeRegistry(providers);
		installBusyRetryWrapping(deps);

		const refreshed = (() => textStream()) as ProviderStreamSimple;
		providers["qoder-cn"] = { api: "qoder-api", streamSimple: refreshed };
		expect(installBusyRetryWrapping(deps)).toEqual(["qoder-cn"]);
	});

	it("delegates to the provider implementation it replaced", async () => {
		const responses: AssistantMessageEventStream[] = [rejectedStream(QUEUED_ERROR), textStream("served")];
		let delegateCalls = 0;
		const providers: Record<string, FakeProvider> = {
			"qoder-cn": {
				api: "qoder-api",
				streamSimple: (() => {
					delegateCalls += 1;
					return responses[delegateCalls - 1];
				}) as ProviderStreamSimple,
			},
		};
		const { deps, registrations } = makeRegistry(providers);
		installBusyRetryWrapping(deps);

		const wrapped = registrations[0]?.streamSimple;
		if (!wrapped) throw new Error("expected qoder-cn to be registered");
		const { message } = await collect(wrapped(streamArgs[0], streamArgs[1], undefined));

		expect(delegateCalls).toBe(2);
		expect(message.stopReason).toBe("stop");
	});
});
