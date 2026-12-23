/**
 * Lemonade Server provider for pi
 * ─────────────────────────────────
 * Registers your local Lemonade Server as a pi provider and **discovers its
 * downloaded models automatically** at `GET /v1/models`, then exposes them
 * through Lemonade's OpenAI-compatible API.
 *
 * Only models that are already downloaded locally appear in the catalogue, so
 * every model registered here is immediately usable without a download step.
 *
 * What is read from the server:
 *
 *   - `GET /v1/models` payload:
 *     - `id`             → pi model id / name
 *     - `max_context_window` → `contextWindow` fallback when `/api/show`
 *                              does not report a context length
 *     - `downloaded`     → only `true` models are included
 *     - `cost_input_per_million` / `cost_output_per_million` →
 *                          `cost.input` / `cost.output` (cloud models)
 *
 *   - `GET /v1/health` — enriches with loaded/pinned model state:
 *     - `all_models_loaded[].pinned` → models currently in memory and pinned.
 *     - `all_models_loaded[].last_use` → sort pinned/loaded by recency.
 *     - `all_models_loaded[].model_name` → matched against `/v1/models` ids.
 *     - Failure is graceful — models retain `pinned: undefined` and sort last.
 *
 *   - Ollama-compatible `POST /api/show` — called for every downloaded model;
 *     **mandatory** — the response determines whether the model is included:
 *     - `capabilities`  → included only when both `"completion"` and `"tools"`
 *                          are present. Ollama reports at most: completion, embedding, tools, vision, thinking. A model with `"completion"` but no `"tools"` is excluded, as are non-LLM deployments.
 *     - `model_info["<id>.context_length"]` → authoritative `contextWindow`,
 *                          takes priority over `max_context_window`.
 *
 * Models are filtered by their Ollama capabilities — only those that report
 * both `"completion"` and `"tools"` appear in the catalogue. They are sorted:
 * 1. **Pinned** (pinned by the user via `/v1/load`) — sorted by decreasing `last_use`.
 * 2. **Loaded** (in memory but not pinned) — sorted by decreasing `last_use`.
 * 3. **Downloaded, non-cloud** — local models not loaded, case-insensitive sort.
 * 4. **Downloaded, cloud recipe** — cloud models, lowest priority, case-insensitive sort.
 *
 * Recipe and label fields from `/v1/models` are used only for sorting and
 * the `/api/show` pre-filter, plus recipe-aware Loom hints; they never decide
 * inclusion. Vision detection is capability-based: models whose `/api/show` reports the
 * `vision` capability are registered with `input: ["text", "image"]`, so pi's
 * image paste/drag reaches them as OpenAI `image_url` content parts (the
 * llama.cpp backend loads the `mmproj` companion automatically).
 * Reasoning detection is capability-based with a builtin-models family
 * fallback:
 * models reporting the `thinking` capability expose thinking-level control;
 * when no model in the catalog reports it, the server is assumed to predate
 * the capability and every model keeps the toggle (per-model `models.json`
 * overrides win). The catalog also labels only some thinking-capable models
 * as `reasoning` (mostly the GGUF variants of families whose vLLM variants
 * are labelled), so an id of a builtin model in a family with a verified
 * working toggle (`isBuiltinModelsThinkingFamily`, `builtin-models-heuristics.ts`) gets
 * the selector too — the matching `thinkingFormat` hint is already in
 * `compat`.
 *
 * `compat.thinkingFormat` for builtin-model ids comes from
 * `builtinModelsCompatHints(id, recipe)` (`builtin-models-heuristics.ts`) —
 * id-based heuristics derived from the fetched builtin-models chat templates
 * and Loom cards: `qwen` for Qwen3.8/Qwen3.8-Flash-Next, K2-Horizon,
 * Spark-X2.6 and Inkling-Loom (their template/card reads `enable_thinking`
 * **and** `reasoning_effort`; Inkling-GGUF stays default `openai`),
 * `qwen-chat-template` for the `enable_thinking`-kwarg families (Qwen3/3.5/
 * 3.6, MiniCPM, GLM-4.5/4.7, Nemotron-3, Ornith, DeepSeek-V4, Gemma-4,
 * Laguna, Mellum, Nanbeige, Sage, Spark-X2.5, …), `deepseek` for
 * DeepSeek-R1-Distill, `chat-template` + kwargs for LFM2.5 and Muse-Glimmer
 * (`reasoning_strength`). Loom always-on cards (Flint, LFM2.5-24B-A2B,
 * Muse-Glimmer) override to `openai` + a medium-only map.
 * `thinkingLevelMap` for those graded-effort models comes from
 * `builtinModelsThinkingLevelMap(id, recipe)` (Qwen3.8: `low`/`medium`/`xhigh`,
 * with `minimal` and `high` hidden as duplicates; Inkling: full
 * `off`…`max`; Spark-X2.6: `low`/`high`; gpt-oss/Muse-Glimmer:
 * none/minimal/low/medium/high; gpt-oss-Loom hides off/minimal/xhigh).
 * The default `openai` format (unchanged) is correct for gpt-oss and inert
 * for the always-on families. A `models.json` `compat` override always wins.
 *
 * Everything else — context window, output cap, reasoning overrides, compat
 * flags — can be customised per-model via `~/.pi/agent/models.json`
 * `modelOverrides` without touching this extension.
 *
 * Select a model with any of:
 *   pi --model 'lemonade/gemma-3-4b-it-GGUF'
 *   pi --models 'lemonade/*'          # cycle every Lemonade model with Ctrl+P
 *   /model                            # inside the TUI, pick a lemonade/… entry
 *
 * Discovery never blocks pi from starting: if the server is down, unreachable,
 * or slow, the provider is still registered with a single `discovery-failed`
 * model and a one-time warning, so it works again as soon as the server is back.
 *
 * Runtime deps: `@earendil-works/pi-ai` (pinned to the pi-bundled version) and
 * `openai` — the SDK's convertMessages/stream helpers and the OpenAI client.
 * Install: `pi install npm:pi-provider-lemonade`
 */

import { readFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type {
	ExtensionAPI,
	ExtensionContext,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type {
	ApiKeyCredential,
	AuthResult,
	Model,
	Provider,
	ProviderStreamOptions,
	RefreshModelsContext,
	SystemOneCompat,
	Usage,
} from "@earendil-works/pi-ai";
import { isModelType } from "@earendil-works/pi-ai";
// pi's own OpenAI-compatible streaming implementation. Under pi, this
// specifier is aliased to the host's bundled pi-ai (both install modes), so
// the "openai-completions" backend always runs the host's own generation,
// not the pi-ai the extension pins.
import {
	stream as hostStream,
	streamSimple as hostStreamSimple,
} from "@earendil-works/pi-ai/compat";
import {
	DEFAULT_MAX_RETRIES,
	DEFAULT_MAX_RETRY_DELAY_MS,
	stream,
	streamSimple,
} from "./lemonade-completions.ts";
import { builtinImageModelHints, builtinModelsCompatHints, builtinModelsThinkingLevelMap, isBuiltinModelsThinkingFamily } from "./builtin-models-heuristics.ts";
import {
	CHAT_CLASSIFIER_API,
	FIXED_CLASSIFIER_API,
	SYSTEM_ONE_CLASSIFIER_API,
	ZERO_SHOT_CLASSIFIER_API,
	builtinFixedClassifierLabels,
	classifyLemonadeClassifier,
	createLemonadeClassifierModel,
	discoverFixedClassifierLabels,
	isLemonadeClassifierModel,
	type LemonadeClassifierApi,
	type LemonadeClassifierMode,
	type LemonadeClassifierModel,
	updateFixedClassifierLabels,
} from "./lemonade-classifiers.ts";
import {
	API_IMAGE_API,
	CHAT_IMAGE_API,
	createLemonadeImageModel,
	generateLemonadeImages,
	isLemonadeImageModel,
	type LemonadeImageModel,
} from "./lemonade-images.ts";
import {
	DEFAULT_BEACON_MS,
	probeServerStatus,
	scanLemonadeServers,
	shouldRunStartupScan,
	type ScannedServer,
} from "./server-scan.ts";

// ── defaults ────────────────────────────────────────────────────────────────

/** Lemonade Server's built-in default host and port (matches `lemonade --help`). */
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 13305;
const DEFAULT_PROVIDER = "lemonade";
/** How long one discovery request may take before it is given up on. */
const DEFAULT_TIMEOUT_MS = 4000;
/** Overall budget for a whole discovery pass (`/v1/models` + `/v1/health` +
 *  every `/api/show`, queried five at a time). Each request keeps its own
 *  `DEFAULT_TIMEOUT_MS`; without an overall deadline a server that accepts
 *  connections but never answers could stall pi startup for
 *  `DEFAULT_TIMEOUT_MS × ceil(modelCount / OLLAMA_CONCURRENCY)` (20 models
 *  ≈ 16 s). Override with `discoveryTimeoutMs` in pi-provider-lemonade.json. */
const DEFAULT_DISCOVERY_TIMEOUT_MS = 20000;
/** Output cap for models whose server does not expose one. */
const DEFAULT_MAX_OUTPUT_TOKENS = 16384;
/** Fallback context window used when both `max_context_window` (from /v1/models)
 *  and the Ollama /api/show `context_length` are missing or non-positive. */
const DEFAULT_CONTEXT_WINDOW = 128000;
/** Placeholder bearer when no key is configured: pi requires a non-empty
 *  key to consider the provider authenticated, and Lemonade ignores the
 *  header entirely when it runs without LEMONADE_API_KEY. (The Lemonade
 *  CLI's `launch` subcommand uses its own `"lemonade"` placeholder for the
 *  agent environment — the value is meaningless to the server either way.) */
const PLACEHOLDER_API_KEY = "sk-lemonade-local";
/** Reachability-probe timeout for the `/login` candidate list and the
 *  network scan (one `GET /v1/health` per candidate/host). */
const PROBE_TIMEOUT_MS = 1000;
/** Option ids for the `/login` select prompt's action entries. */
const SCAN_OPTION_ID = "__scan-lemonade";
const CUSTOM_OPTION_ID = "__custom-lemonade-url";

// ── Streaming mode switch ────────────────────────────────────────────────────
//
// Which implementation streams the response is selected by `streamingMode`
// in `pi-provider-lemonade.json` (agent directory — see the extension
// config file section below):
//
//   "extension" (default) — this extension's fork: Lemonade error
//                            reporting and retry tuning
//   "builtin"             — pi's built-in OpenAI-compatible streaming
//                            (the host's pi-ai, via the compat alias above)
//
// The deprecated `x-pi-provider-lemonade` header in the lemonade provider's
// models.json `headers` still selects it per request when the file does not
// set `streamingMode` ("openai-completions" = builtin, anything else =
// extension). The header is a private extension channel: it rides on the
// request to the Lemonade server (which ignores it), and both the
// session-start notice and the per-request dispatch read it.
export const COMPLETIONS_HEADER = "x-pi-provider-lemonade";
export type CompletionsMode = "lemonade-completions" | "openai-completions";

function completionsHeaderValue(
	headers?: Record<string, string | null>,
): string | undefined {
	if (!headers) return undefined;
	const exact = headers[COMPLETIONS_HEADER];
	if (exact !== undefined && exact !== null) return exact;
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === COMPLETIONS_HEADER && value !== null) {
			return value;
		}
	}
	return undefined;
}

/** Resolve the streaming backend from the request headers. */
export function resolveCompletionsMode(headers?: Record<string, string | null>): {
	mode: CompletionsMode;
	value: string | undefined;
} {
	const value = completionsHeaderValue(headers);
	return {
		mode:
			value === "openai-completions"
				? "openai-completions"
				: "lemonade-completions",
		value,
	};
}

/**
 * Startup warning for the deprecated header: an unrecognized value (the
 * recognized values are the ones the switch understands — the untested-pi
 * warning was removed, the escape hatch to the built-in backend is
 * documented in the README instead of announced at startup).
 */
export function completionsWarnings(
	headerValue: string | undefined,
): string[] {
	if (
		headerValue === undefined ||
		headerValue === "openai-completions" ||
		headerValue === "lemonade-completions"
	) {
		return [];
	}
	return [
		`Invalid "${COMPLETIONS_HEADER}" value "${headerValue}" (expected "openai-completions" or "lemonade-completions") — using "lemonade-completions".`,
	];
}

/** Read the switch from the provider's composed auth (models.json headers). */
async function readCompletionsHeader(
	ctx: ExtensionContext,
	providerId: string,
): Promise<string | undefined> {
	try {
		const registry = ctx.modelRegistry;
		if (!registry || typeof registry.getProviderAuth !== "function") {
			return undefined;
		}
		const result = await registry.getProviderAuth(providerId);
		return completionsHeaderValue(result?.auth?.headers);
	} catch {
		return undefined;
	}
}

// ── Extension config file ───────────────────────────────────────────────────
//
// `pi-provider-lemonade.json` in the agent directory (`PI_CODING_AGENT_DIR`,
// or `~/.pi/agent` by default — the same directory as `auth.json` and
// `models.json`) holds the extension's configuration:
//
//   {
//     "discoveryTimeoutMs": 20000,        // overall discovery budget (ms)
//     "streamingMode": "builtin"          // "extension" | "builtin"
//   }
//
// Both keys are optional; a missing file means all defaults. The file takes
// precedence over the deprecated sources: the `LEMONADE_DISCOVERY_TIMEOUT_MS`
// env var and the models.json `x-pi-provider-lemonade` header. It is read
// once per extension load (a /reload re-runs the factory and re-reads it);
// a malformed file never breaks startup — it warns once and falls back.

export const EXTENSION_CONFIG_FILE = "pi-provider-lemonade.json";

/** Parsed and validated pi-provider-lemonade.json content. */
export interface ExtensionFileConfig {
	/** Overall discovery budget in ms (replaces LEMONADE_DISCOVERY_TIMEOUT_MS). */
	discoveryTimeoutMs?: number;
	/**
	 * Streaming implementation (replaces the x-pi-provider-lemonade header):
	 * "lemonade-completions" for "extension", "openai-completions" for
	 * "builtin".
	 */
	streamingMode?: CompletionsMode;
	/**
	 * Run the background startup scan. Unset → the platform default
	 * (on on Linux, off on macOS/Windows — their firewalls prompt about
	 * the beacon listener's inbound UDP); true forces it on, false off.
	 * The on-demand /login scan is never affected.
	 */
	startupScan?: boolean;
	/** Problems found while parsing the file (unknown keys, bad values). */
	warnings: string[];
}

/** The agent directory: `PI_CODING_AGENT_DIR` (`~/` expanded) or `~/.pi/agent`. */
function agentDir(env: Record<string, string | undefined>): string {
	const raw = (env.PI_CODING_AGENT_DIR ?? "").trim();
	if (!raw) return path.join(os.homedir(), ".pi", "agent");
	return raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
}

/**
 * Parse and validate the extension config file content. Throws on malformed
 * JSON or a non-object top level; per-key problems are collected in
 * `warnings` (the offending key is ignored, the rest of the file applies).
 */
export function parseExtensionConfig(raw: string): ExtensionFileConfig {
	const data: unknown = JSON.parse(raw);
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new Error("the top-level JSON value must be an object");
	}
	const obj = data as Record<string, unknown>;
	const warnings: string[] = [];
	for (const key of Object.keys(obj)) {
		if (
			key !== "discoveryTimeoutMs" &&
			key !== "streamingMode" &&
			key !== "startupScan"
		) {
			warnings.push(
				`ignoring unknown key "${key}" in ${EXTENSION_CONFIG_FILE} (known keys: discoveryTimeoutMs, streamingMode, startupScan)`,
			);
		}
	}
	const config: ExtensionFileConfig = { warnings };
	if (obj.discoveryTimeoutMs !== undefined) {
		// Same strictness as the env var: a positive integer (a JSON number,
		// not a digit string).
		if (
			typeof obj.discoveryTimeoutMs === "number" &&
			Number.isInteger(obj.discoveryTimeoutMs) &&
			obj.discoveryTimeoutMs > 0
		) {
			config.discoveryTimeoutMs = obj.discoveryTimeoutMs;
		} else {
			warnings.push(
				`ignoring the invalid "discoveryTimeoutMs" (${JSON.stringify(obj.discoveryTimeoutMs)}) in ${EXTENSION_CONFIG_FILE}, using ${DEFAULT_DISCOVERY_TIMEOUT_MS}`,
			);
		}
	}
	if (obj.streamingMode !== undefined) {
		if (obj.streamingMode === "extension" || obj.streamingMode === "builtin") {
			config.streamingMode =
				obj.streamingMode === "builtin"
					? "openai-completions"
					: "lemonade-completions";
		} else {
			warnings.push(
				`ignoring the invalid "streamingMode" (${JSON.stringify(obj.streamingMode)}) in ${EXTENSION_CONFIG_FILE} (expected "extension" or "builtin"), using "extension"`,
			);
		}
	}
	if (obj.startupScan !== undefined) {
		if (typeof obj.startupScan === "boolean") {
			config.startupScan = obj.startupScan;
		} else {
			warnings.push(
				`ignoring the invalid "startupScan" (${JSON.stringify(obj.startupScan)}) in ${EXTENSION_CONFIG_FILE} (expected true or false), using the platform default`,
			);
		}
	}
	return config;
}

/**
 * Read the extension config file from the agent directory. Never throws: a
 * missing file yields an empty config; a malformed file yields warnings and
 * an empty config, so a typo in the file can never block pi startup.
 */
export async function readExtensionConfig(
	// The `?? {}` makes the default honest on non-Node hosts (where
	// `process` is absent) — see `readConfig`.
	env: Record<string, string | undefined> = (
		(globalThis as { process?: NodeJS.Process }).process?.env ?? {}
	) as Record<string, string | undefined>,
): Promise<ExtensionFileConfig> {
	const dir = agentDir(env);
	try {
		const raw = await readFile(path.join(dir, EXTENSION_CONFIG_FILE), "utf8");
		return parseExtensionConfig(raw);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { warnings: [] };
		}
		const message = error instanceof Error ? error.message : String(error);
		return {
			warnings: [
				`could not read ${EXTENSION_CONFIG_FILE} in ${dir} (${message}) — using defaults`,
			],
		};
	}
}

// ── Config ────────────────────────────────────────────────────────────────────

/**
 * One entry of Lemonade's `GET /v1/models` payload, plus the fields discovery
 * attaches while building the catalog.
 *
 * **Read:** `id`, `downloaded`, `max_context_window`, `recipe` (sorting and
 * recipe-aware builtin hints — never for filtering), `cost_input_per_million`, `cost_output_per_million`,
 * and the discovery-populated `capabilities`, `contextLength`, `pinned`,
 * `last_use`, `_showFailed`.
 *
 * **Read since the label pre-filter:** `labels` — used only as a cheap
 * oracle to skip `/api/show` probes for entries that provably cannot qualify
 * (a non-chat deployment mode and no `tool-calling`); `/api/show` remains the
 * capability + context-length authority.
 *
 * **Documented payload, never read:** `created`, `object`, `owned_by`,
 * `checkpoint`, `size`, `suggested`, `update_available`. They are
 * declared so the parsed payload stays typed (and the test fixture honest), not
 * because anything consults them — name labels and `update_available` were
 * dropped deliberately (they are not standard Lemonade fields).
 */
export interface LemonadeModel {
	id: string;
	/** Documented payload, never read (see the interface doc). */
	created?: number;
	/** Documented payload, never read (see the interface doc). */
	object?: string;
	/** Documented payload, never read (see the interface doc). */
	owned_by?: string;
	/** Documented payload, never read (see the interface doc). */
	checkpoint?: string;
	/** Still present in `/v1/models`; used to sort cloud recipes last and to
	 *  pick recipe-aware builtin-model hints for Loom bundles. */
	recipe?: string;
	/** Documented payload, never read (see the interface doc). */
	size?: number;
	max_context_window?: number;
	/** `/v1/models` context length; classifier discovery uses it (classifiers
	 *  never query `/api/show` for context — its classifier context is often -1). */
	context_length?: number;
	/** Capabilities reported by the mandatory Ollama-compatible `/api/show`
	 *  request — populated during discovery. A model is only included when this
	 *  reports both `"completion"` and `"tools"`. */
	capabilities?: string[];
	/** Internal: set when the mandatory `/api/show` probe itself failed (transport
	 *  error or non-2xx), as distinct from a probe that answered "not capable".
	 *  A catalog that is empty only because every probe failed is a discovery
	 *  failure, not an honest "nothing usable" answer. */
	_showFailed?: boolean;
	/** Context length from the Ollama-compatible `/api/show` endpoint,
	 *  populated during discovery. Takes priority over `max_context_window`. */
	contextLength?: number;
	downloaded?: boolean;
	/** Documented payload, never read (see the interface doc). */
	suggested?: boolean;
	/** Documented payload, never read (see the interface doc). */
	update_available?: boolean;
	/** Server-side capability/characteristic tags. Read only as the
	 *  pre-filter oracle (skip `/api/show` for provable non-chat entries);
	 *  capability detection itself still comes from `/api/show`. Image
	 *  discovery also reads them (the deployment/capability oracle for
	 *  image models — `image`, `edit`, `upscaling`, `video`, `3d`). */
	labels?: string[];
	/** Omni collection component model ids (`recipe: "collection.omni"`).
	 *  Image discovery resolves their labels from the downloaded entries to
	 *  decide image/edit/vision capability; chat discovery ignores them. */
	components?: string[];
	/** Recipe-specific options (`/v1/models`, e.g. sd-cpp `steps`/`width`).
	 *  Declared for payload honesty; image discovery does not read them. */
	recipe_options?: Record<string, unknown>;
	/** Whether the model is currently pinned (from `GET /v1/health`).
	 *  Populated during discovery; `true` models are sorted first. */
	pinned?: boolean;
	/** Unix timestamp of last access (load or inference), from `GET /v1/health`.
	 *  Used to sort pinned and loaded models by recency. */
	last_use?: number;
	/** Input pricing in USD per 1 M tokens (cloud models only; omitted or < 0 when unknown). */
	cost_input_per_million?: number;
	/** Output pricing in USD per 1 M tokens (cloud models only; omitted or < 0 when unknown). */
	cost_output_per_million?: number;
}

export interface LemonadeConfig {
	/** Server base URL (no `/v1`): discovery appends `/v1/models` etc. itself;
	 *  the *provider* registration adds `/v1` for the OpenAI-compatible API. */
	baseUrl: string;
	/** API key sent as `Authorization: Bearer`. */
	apiKey: string;
	provider: string;
	timeoutMs: number;
	/** Overall budget for one discovery pass (see DEFAULT_DISCOVERY_TIMEOUT_MS). */
	discoveryTimeoutMs: number;
	maxOutputTokens: number;
	contextWindow: number;
	/** Corrections made to malformed environment configuration, e.g. an invalid
	 *  port in `LEMONADE_HOST`. Empty when the environment is usable as given.
	 *  Surfaced in the startup notice so a silently replaced port is visible
	 *  instead of showing up later as a confusing connection error. */
	warnings: string[];
}

/**
 * Find the colon separating host and port, or -1 when the string carries no
 * port. Bracketed IPv6 (`[::1]:8080`): the colon after `]`, if any.
 * Unbracketed: the last colon, but only if there is at most one — multiple
 * colons indicate a raw IPv6 address, which carries no port here.
 * (SDK: the port/host section of `parse_target_url`.)
 */
function findPortSeparator(remaining: string): number {
	const closeBracket = remaining.indexOf("]");
	if (remaining.startsWith("[") && closeBracket !== -1) {
		return remaining.indexOf(":", closeBracket);
	}
	let colonCount = 0;
	for (const c of remaining) {
		if (c === ":") colonCount += 1;
	}
	return colonCount <= 1 ? remaining.lastIndexOf(":") : -1;
}

/**
 * Parse a target URL or host string into its constituent parts.
 *
 * Faithful port of `lemon::utils::parse_target_url` from the Lemonade SDK
 * (`.pi/lemonade/src/cpp/server/utils/url_utils.cpp`), which parses the
 * `LEMONADE_HOST` env/CLI value. Accepted inputs (same as the SDK):
 *
 *   127.0.0.1                  host only
 *   127.0.0.1:13305            host:port
 *   http://127.0.0.1:13305     URL (case-insensitive scheme sets isSsl)
 *   https://my-server.com      scheme without port → 443 when overriding
 *   [::1]:13305 / ::1          bracketed / raw IPv6
 *   any of the above with a trailing path/query/fragment (stripped)
 *
 * @param inputHost  Raw value: host, host:port, or URL.
 * @param port       Incoming port; retained unless the URL specifies a
 *                   (valid) one, or a scheme triggers the override below.
 * @param isSsl      Incoming flag; only overwritten when a scheme matches.
 * @param overrideDefaultPort  When true and a scheme is present without an
 *                   explicit port, the port becomes 443 (https) / 80 (http).
 * @returns Parsed parts. `port === -1` flags an invalid port (SDK parity —
 *          the SDK keeps -1 and lets the connection fail).
 */
export function parseTargetUrl(
	inputHost: string,
	port: number,
	isSsl: boolean,
	overrideDefaultPort = true,
): { host: string; port: number; isSsl: boolean } {
	let remaining = inputHost;
	let hasScheme = false;

	// Case-insensitive scheme matching (SDK: starts_with_case_insensitive).
	const lower = remaining.toLowerCase();
	if (lower.startsWith("https://")) {
		isSsl = true;
		remaining = remaining.slice(8);
		hasScheme = true;
	} else if (lower.startsWith("http://")) {
		isSsl = false;
		remaining = remaining.slice(7);
		hasScheme = true;
	}

	// Strip path, query parameters, or fragments.
	const limitPos = remaining.search(/[/?#]/);
	if (limitPos !== -1) {
		remaining = remaining.slice(0, limitPos);
	}

	// Parse port and host.
	const colonPos = findPortSeparator(remaining);

	if (colonPos !== -1) {
		const host = remaining.slice(0, colonPos);
		const portStr = remaining.slice(colonPos + 1);
		// std::from_chars parity: the whole string must be base-10 digits in
		// 1..65535 (no sign, no hex, no trailing garbage).
		const parsed = /^\d+$/.test(portStr) ? Number(portStr) : NaN;
		const valid =
			Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535;
		return { host, port: valid ? parsed : -1, isSsl };
	}

	const host = remaining;
	if (hasScheme && overrideDefaultPort) {
		return { host, port: isSsl ? 443 : 80, isSsl };
	}
	return { host, port, isSsl };
}

/**
 * Enclose raw IPv6 address strings in brackets ([::1]) for use in URLs.
 * Port of `lemon::utils::bracket_host_if_ipv6`.
 */
export function bracketHostIfIpv6(host: string): string {
	if (host.includes(":") && !host.startsWith("[")) {
		return `[${host}]`;
	}
	return host;
}

/** Read configuration from the environment (and the extension config file).
 *  Called on every extension load (and /reload). */
export function readConfig(
	// The `?? {}` makes the default honest on non-Node hosts (where
	// `process` is absent): `readConfig()` with no env then sees an empty
	// environment and the built-in defaults, instead of throwing on the
	// first `_env.LEMONADE_HOST` access.
	_env: Record<string, string | undefined> = (
		(globalThis as { process?: NodeJS.Process }).process?.env ?? {}
	) as Record<string, string | undefined>,
	// The parsed pi-provider-lemonade.json (see readExtensionConfig). Its
	// values take precedence over the deprecated env sources.
	_file: ExtensionFileConfig = { warnings: [] },
): LemonadeConfig {
	// LEMONADE_HOST is parsed exactly like the Lemonade SDK CLI does
	// (src/cpp/cli/main.cpp → lemon::utils::parse_target_url): it may be a
	// bare host, host:port, or a full http(s):// URL. A set LEMONADE_PORT
	// suppresses the scheme-default port override (80/443) — the SDK's
	// `!explicit_port`, since CLI11 counts env-sourced option values as
	// explicit. An invalid LEMONADE_PORT falls back to the built-in default
	// (CLI11 would reject it outright).
	const host = (_env.LEMONADE_HOST ?? "").trim() || DEFAULT_HOST;
	const portEnv = _env.LEMONADE_PORT;
	// Same strictness as `parseTargetUrl`'s port validation (SDK
	// `std::from_chars` parity): trimmed, base-10 digits only, 1..65535.
	// An out-of-range value (`99999`) or a non-decimal one (`0x10`) must not
	// reach the base URL — it would only surface later as a confusing
	// connection error instead of a named correction.
	const envPortRaw = (portEnv ?? "").trim();
	// Explicitness is judged on the *trimmed* value: a whitespace-only
	// `LEMONADE_PORT` counts as unset (matching the API-key handling in
	// `cleanEnvKey`) rather than "explicit but invalid" — so it neither
	// warns nor suppresses the scheme-default port override.
	const explicitPort = envPortRaw !== "";
	const envPort = /^\d+$/.test(envPortRaw) ? Number(envPortRaw) : NaN;
	const hasValidPortEnv =
		Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535;
	// Port used when `LEMONADE_HOST` carries no (valid) port of its own.
	const initialPort = hasValidPortEnv ? envPort : DEFAULT_PORT;
	const warnings: string[] = [];
	if (explicitPort && !hasValidPortEnv) {
		warnings.push(
			`ignoring the invalid LEMONADE_PORT ("${portEnv}"), using ${initialPort}`,
		);
	}
	const parsed = parseTargetUrl(host, initialPort, false, !explicitPort);
	// `parseTargetUrl` keeps the SDK's `-1` sentinel for a malformed port: the
	// SDK CLI lets the connection fail, but pi needs a base URL it can actually
	// dial — `http://host:-1` would only produce a confusing fetch error. Fall
	// back to the port the environment asked for (`LEMONADE_PORT` when valid,
	// otherwise the built-in default) and report the correction.
	let port = parsed.port;
	if (port === -1) {
		warnings.push(
			`ignoring the invalid port in LEMONADE_HOST ("${host}"), using ${initialPort}`,
		);
		port = initialPort;
	}
	// Overall discovery budget: pi-provider-lemonade.json wins over the
	// deprecated LEMONADE_DISCOVERY_TIMEOUT_MS — a set env var is reported
	// either way, so the startup notice can point at the file.
	const envTimeoutSet =
		_env.LEMONADE_DISCOVERY_TIMEOUT_MS !== undefined &&
		_env.LEMONADE_DISCOVERY_TIMEOUT_MS.trim() !== "";
	let discoveryTimeoutMs: number;
	if (_file.discoveryTimeoutMs !== undefined) {
		discoveryTimeoutMs = _file.discoveryTimeoutMs;
		if (envTimeoutSet) {
			warnings.push(
				`LEMONADE_DISCOVERY_TIMEOUT_MS is deprecated and ignored — "discoveryTimeoutMs" in ${EXTENSION_CONFIG_FILE} takes precedence`,
			);
		}
	} else {
		discoveryTimeoutMs = readDiscoveryTimeoutMs(_env, warnings);
		if (envTimeoutSet) {
			warnings.push(
				`LEMONADE_DISCOVERY_TIMEOUT_MS is deprecated — set "discoveryTimeoutMs" in ${EXTENSION_CONFIG_FILE} instead`,
			);
		}
	}
	return {
		baseUrl: buildBaseUrl(parsed.host, port, parsed.isSsl),
		// Key resolution matches the Lemonade CLI: a non-empty (after
		// trimming) LEMONADE_ADMIN_API_KEY overrides LEMONADE_API_KEY
		// (src/cpp/cli/main.cpp). Lemonade ignores the key unless
		// LEMONADE_API_KEY is set server-side, but pi requires a non-empty
		// one to consider the provider authenticated. Whitespace is trimmed
		// — a padded key would not match the server's stored value, and a
		// whitespace-only value is treated as unset.
		apiKey:
			cleanEnvKey(_env.LEMONADE_ADMIN_API_KEY) ||
			cleanEnvKey(_env.LEMONADE_API_KEY) ||
			PLACEHOLDER_API_KEY,
		provider: DEFAULT_PROVIDER,
		timeoutMs: DEFAULT_TIMEOUT_MS,
		discoveryTimeoutMs,
		maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		warnings,
	};
}

/** Overall discovery budget from the deprecated `LEMONADE_DISCOVERY_TIMEOUT_MS`
 *  env var: the value when it is a positive integer, otherwise
 *  `DEFAULT_DISCOVERY_TIMEOUT_MS`. A malformed override is reported by
 *  pushing onto the caller's `warnings` array, so the startup notice can
 *  name the value that was ignored. (The primary source is
 *  `discoveryTimeoutMs` in pi-provider-lemonade.json — see `readConfig`.) */
function readDiscoveryTimeoutMs(
	env: Record<string, string | undefined>,
	warnings: string[],
): number {
	const raw = env.LEMONADE_DISCOVERY_TIMEOUT_MS;
	// Same strictness as `parseTargetUrl`'s port validation: trimmed,
	// base-10 digits only. `Number()` alone would accept `0x10` (→ a 16 ms
	// budget) and `1e3` (→ 1000 ms) — the bug class the `LEMONADE_PORT`
	// hardening removed.
	const trimmed = (raw ?? "").trim();
	const ms = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
	if (Number.isInteger(ms) && ms > 0) return ms;
	if (raw !== undefined && raw !== "") {
		warnings.push(
			`ignoring the invalid LEMONADE_DISCOVERY_TIMEOUT_MS ("${raw}"), using ${DEFAULT_DISCOVERY_TIMEOUT_MS}`,
		);
	}
	return DEFAULT_DISCOVERY_TIMEOUT_MS;
}

/**
 * Construct a base URL from parsed parts (without `/v1`). Mirrors the SDK
 * client's URL construction (`LemonadeClient::make_client`): scheme from
 * `isSsl`, raw IPv6 hosts bracketed, explicit port.
 */
export function buildBaseUrl(host: string, port: number, isSsl = false): string {
	return `${isSsl ? "https" : "http"}://${bracketHostIfIpv6(host)}:${port}`;
}

/**
 * Normalize the server URL entered at `/login lemonade`.
 *
 * Unlike `parseTargetUrl` (which strips path/query/fragment for `LEMONADE_HOST`
 * SDK parity), a credential URL may carry a reverse-proxy **path prefix** —
 * that is one of the reasons it exists — and the path must survive. The result
 * is the *server base*: the extension appends `/v1` itself (discovery paths
 * and the `auth.baseUrl` returned by `resolve()`).
 *
 * Accepted: a full `http://`/`https://` URL, or a schemeless `host[:port]`
 * (treated as `http://`, matching how `LEMONADE_HOST` treats a bare host).
 * Trailing slashes and a trailing `/v1` (users pasting the full API URL) are
 * removed; query and fragment are dropped.
 *
 * @throws when the value is empty or does not parse as an http(s) URL.
 */
export function normalizeLemonadeServerUrl(value: string): string {
	const raw = value.trim();
	if (!raw) throw new Error("Lemonade server URL is empty");
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
	const url = new URL(withScheme);
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`Lemonade server URL must use http or https: ${raw}`);
	}
	url.hash = "";
	url.search = "";
	url.pathname = url.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "") || "/";
	return url.toString().replace(/\/$/u, "");
}

// ── model filtering & mapping ────────────────────────────────────────────────

/**
 * Should this Lemonade model entry appear in the pi catalogue?
 *
 * Two criteria:
 * 1. `downloaded === true` — the model is already present locally.
 * 2. The mandatory `/api/show` request populated `capabilities` with both
 *    `"completion"` and `"tools"` — confirming it is a chat-completion LLM
 *    (not image generation, embeddings, speech-to-text, etc.).
 *
 * Recipe and labels are not a capability decision — capability detection
 * from `/api/show` is the source of truth: Lemonade uses distinct backends
 * that do not expose `completion`+`tools` capabilities and are therefore
 * excluded here. Labels are only the cheap `/api/show` pre-filter; `recipe`
 * is passed to the builtin-model hints for Loom cards.
 */

/**
 * Sanitize a model ID by replacing forward slash and whitespace with `_`.
 *
 * Replaced characters:
 * - `/` - would corrupt the `lemonade/<id>` selection format
 * - Whitespace (`\s`) - breaks CLI/TUI model selection
 */
export function sanitizeModelId(id: string): string {
	return id.replace(/[\s/]/g, "_");
}

export function isChatCompletionLLM(m: LemonadeModel): boolean {
	if (!m.downloaded) return false;
	const caps = m.capabilities;
	return (
		Array.isArray(caps) && caps.includes("completion") && caps.includes("tools")
	);
}

/** Cost rates from `/v1/models`; cloud models carry them, local models do not. */
function lemonadeCostRates(m: LemonadeModel): {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
} {
	return {
		input:
			m.cost_input_per_million != null && m.cost_input_per_million > 0
				? m.cost_input_per_million
				: 0,
		output:
			m.cost_output_per_million != null && m.cost_output_per_million > 0
				? m.cost_output_per_million
				: 0,
		cacheRead: 0,
		cacheWrite: 0,
	};
}

/** Classifier context: `/v1/models` only (classifier `/api/show` is often -1
 *  and reports no capabilities). Non-positive values fall back. */
function classifierContextWindow(
	m: LemonadeModel,
	config: LemonadeConfig,
): number {
	const cw = m.context_length ?? m.max_context_window;
	return !cw || cw <= 0 ? config.contextWindow : cw;
}

function hasLabel(m: LemonadeModel, label: string): boolean {
	return m.labels?.some((entry) => entry.toLowerCase() === label) ?? false;
}

/** Native classifier type from `/v1/models` labels. Accepts the legacy
 *  `classifier` label alias and gives `systemone` precedence over `zero-shot`. */
export function classifierModeFor(
	m: LemonadeModel,
): LemonadeClassifierMode | undefined {
	if (!hasLabel(m, "classification") && !hasLabel(m, "classifier")) {
		return undefined;
	}
	if (hasLabel(m, "systemone")) return "systemone";
	if (hasLabel(m, "zero-shot")) return "zero-shot";
	return "fixed";
}

/** Whether the entry can be used as an LLM-as-classifier chat overlay. */
function chatClassifierCandidate(
	m: LemonadeModel,
	show?: LemonadeModel,
): boolean {
	if (classifierModeFor(m)) return false;
	// Omni collections return no usable text content/logprobs from the
	// OpenAI-compatible chat endpoint, so they are not offered as classifiers.
	const recipe = m.recipe ?? show?.recipe;
	if (typeof recipe === "string" && recipe.startsWith("collection.omni")) {
		return false;
	}
	return (
		hasLabel(m, "chat") ||
		show?.capabilities?.includes("completion") === true
	);
}

/** Build classifier models from the raw downloaded `/v1/models` entries.
 *
 *  Native classifier entries come from labels; aliases are independent
 *  entries (labels/recipe/downloaded/context/size inherited) and both target
 *  and alias register. Chat-capable entries without a native classifier get a
 *  chat-overlay classifier, including no-tools chat models and aliases.
 */
export function toClassifierModels(
	downloaded: LemonadeModel[],
	healthEnriched: LemonadeModel[] = [],
	showEnriched: LemonadeModel[] = [],
	config: LemonadeConfig,
): LemonadeClassifierModel[] {
	// `healthEnriched` contains every downloaded model; only entries with a
	// defined `pinned` flag are actually loaded. Filtering by `pinned !== undefined`
	// prevents unloaded classifier overlays from being marked `loaded: true`.
	const loadedHealthById = new Map(
		healthEnriched
			.filter((m) => m.pinned !== undefined)
			.map((m) => [m.id, m]),
	);
	const showById = new Map(showEnriched.map((m) => [m.id, m]));
	const nativeIds = new Set<string>();
	const classifiers: LemonadeClassifierModel[] = [];

	const build = (
		m: LemonadeModel,
		mode: LemonadeClassifierMode,
	): LemonadeClassifierModel => {
		const health = loadedHealthById.get(m.id);
		const recipe = m.recipe ?? health?.recipe;
		const image =
			hasLabel(m, "vision") ||
			showById.get(m.id)?.capabilities?.includes("vision") === true;
		const isNative = mode !== "chat";
		const labels =
			mode === "fixed" ? builtinFixedClassifierLabels(m.id) : undefined;
		const compat: SystemOneCompat | undefined =
			mode === "systemone" && image
				? { imageInput: "images", sendImageOptInHeader: false }
				: undefined;
		return createLemonadeClassifierModel({
			mode,
			id: m.id,
			name: sanitizeModelId(m.id),
			provider: config.provider,
			baseUrl: config.baseUrl + "/v1",
			input: image ? ["text", "image"] : ["text"],
			cost:
				mode === "chat"
					? lemonadeCostRates(m)
					: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: classifierContextWindow(m, config),
			...(recipe ? { recipe } : {}),
			...(isNative && labels ? { labels } : {}),
			...(m.size !== undefined && m.size > 0 ? { modelSizeGB: m.size } : {}),
			...(health ? { loaded: true } : {}),
			...(health?.pinned === true ? { pinned: true } : {}),
			...(compat ? { compat } : {}),
		});
	};

	for (const m of downloaded) {
		const mode = classifierModeFor(m);
		if (!mode) continue;
		nativeIds.add(m.id);
		classifiers.push(build(m, mode));
	}
	for (const m of downloaded) {
		if (nativeIds.has(m.id)) continue;
		if (!chatClassifierCandidate(m, showById.get(m.id))) continue;
		classifiers.push(build(m, "chat"));
	}
	return classifiers;
}

/** Resolve an Omni collection's component entries: the planner is the first
 *  `chat` component, the image component is the first `image`/
 *  `image-generation`/`diffusion` component. Returns `undefined` when the
 *  collection has no image component (not an image model) or when the
 *  component entries are unavailable. */
function omniImageComponents(
	m: LemonadeModel,
	downloadedById: Map<string, LemonadeModel>,
): { vision: boolean; edit: boolean } | undefined {
	const components = Array.isArray(m.components)
		? m.components
				.map((id) => downloadedById.get(id))
				.filter((entry): entry is LemonadeModel => entry !== undefined)
		: [];
	if (components.length === 0) return undefined;
	const planner = components.find((component) => hasLabel(component, "chat"));
	const imageComponent = components.find(
		(component) =>
			hasLabel(component, "image") ||
			hasLabel(component, "image-generation") ||
			hasLabel(component, "diffusion"),
	);
	if (!imageComponent) return undefined;
	return {
		vision: planner ? hasLabel(planner, "vision") : false,
		edit: components.some((component) => hasLabel(component, "edit")),
	};
}

/** Build native image models from the raw downloaded `/v1/models` entries.
 *
 *  Omni collections (`collection.omni`) become `lemonade-image-chat` models;
 *  `image` deployments become `lemonade-image` models. Upscaling/video/3D
 *  entries are classified by the heuristics but not registered here, and a
 *  model labelled both `image` and `video` counts as an image model (Lemonade
 *  routes on `image` when both labels are present). Label-less `sd-cpp`
 *  entries are image models by the recipe's documented default.
 *
 *  Ordering (the only discoverability aid — pi has no runtime image-model
 *  default): chat-image → API edit-capable → API generation-only; within a
 *  rank pinned → loaded → suggested → id.
 */
export function toImageModels(
	downloaded: LemonadeModel[],
	healthEnriched: LemonadeModel[] = [],
	config: LemonadeConfig,
): LemonadeImageModel[] {
	const downloadedById = new Map(downloaded.map((m) => [m.id, m]));
	// `healthEnriched` carries every downloaded entry; `pinned !== undefined`
	// means the model is loaded (pinned true or loaded-but-not-pinned).
	const loadedHealthById = new Map(
		healthEnriched
			.filter((m) => m.pinned !== undefined)
			.map((m) => [m.id, m]),
	);
	const built: Array<{
		model: LemonadeImageModel;
		rank: number;
		pinned: boolean;
		loaded: boolean;
		suggested: boolean;
		id: string;
	}> = [];

	for (const m of downloaded) {
		const hints = builtinImageModelHints(m.id, m.recipe, m.labels);
		const kind =
			hints?.kind ??
			// Label-less older servers: the sd-cpp recipe's documented
			// default deployment mode is `image`.
			(m.recipe === "sd-cpp" && !(m.labels ?? []).length
				? "api-image"
				: undefined);
		if (kind !== "chat-image" && kind !== "api-image") continue;

		let input: ("text" | "image")[] = ["text"];
		if (kind === "chat-image") {
			const components = omniImageComponents(m, downloadedById);
			if (!components) continue;
			if (components.vision) input = ["text", "image"];
		} else if (hints?.edit === true) {
			input = ["text", "image"];
		}

		const health = loadedHealthById.get(m.id);
		const api =
			kind === "chat-image"
				? CHAT_IMAGE_API
				: API_IMAGE_API;
		built.push({
			model: createLemonadeImageModel({
				id: m.id,
				name: sanitizeModelId(m.id),
				api,
				provider: config.provider,
				baseUrl: config.baseUrl + "/v1",
				input,
				output: kind === "chat-image" ? ["text", "image"] : ["image"],
				cost: lemonadeCostRates(m),
			}),
			rank:
				kind === "chat-image"
					? 0
					: hints?.edit === true
						? 1
						: 2,
			pinned: health?.pinned === true,
			loaded: health !== undefined,
			suggested: m.suggested === true,
			id: m.id,
		});
	}

	built.sort((a, b) => {
		if (a.rank !== b.rank) return a.rank - b.rank;
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
		if (a.loaded !== b.loaded) return a.loaded ? -1 : 1;
		if (a.suggested !== b.suggested) return a.suggested ? -1 : 1;
		return a.id.toLowerCase().localeCompare(b.id.toLowerCase());
	});
	return built.map((entry) => entry.model);
}

/**
 * Map one `/v1/models` entry to a pi `Model<"openai-completions">`.
 *
 * - `reasoning` is derived from the `thinking` capability (Ollama-compatible
 *   `/api/show`, label-derived server-side from the model's `reasoning`
 *   metadata): models reporting it get thinking-level control exposed (the
 *   selected level goes on the wire, default `openai` format →
 *   `reasoning_effort`); models that do not get `reasoning: false` (no
 *   thinking parameters are sent, the TUI selector is hidden). When no model
 *   in the whole catalog reports `thinking`, the server is assumed to
 *   predate the capability and the legacy `true` default is kept (a silent
 *   server must not strip the toggle from every model). Per-model overrides
 *   in `models.json` always win.
 * - `input` is `["text", "image"]` when the model reports the `vision`
 *   capability (Ollama-compatible `/api/show`, label-derived from GGUF
 *   metadata) and `["text"]` otherwise — pi's image paste/drag then reaches
 *   the model as OpenAI `image_url` content parts, which Lemonade forwards
 *   to the backend (the llama.cpp backend loads the `mmproj` companion
 *   automatically). Vision models without an `mmproj` file fail on image
 *   input (lemonade-sdk/lemonade#955); image tokens consume the text
 *   context window. Override per-model in `models.json` if needed.
 * - `thinkingLevelMap` is `{ off, medium }` only by default (matching the
 *   built-in llama.cpp provider — local templates understand at most a
 *   boolean or a few levels). `off: "none"` deliberately deviates from the
 *   built-in provider's `off: "off"`: the `openai` format sends the map value
 *   as `reasoning_effort`, and llama.cpp accepts none/minimal/low/medium/high
 *   (`none` is the hard disable; `off` is not a valid value). Builtin-model
 *   ids whose templates/cards accept a graded effort or whose Loom cards
 *   are always-on get a per-model map from
 *   `builtinModelsThinkingLevelMap(id, recipe)` instead. Builtin-model ids
 *   additionally get `compat.thinkingFormat` (and, for LFM2.5/Muse-Glimmer,
 *   `compat.chatTemplateKwargs`) from `builtinModelsCompatHints(id, recipe)`
 *   in `builtin-models-heuristics.ts` — id/recipe heuristics derived from
 *   the fetched builtin-models chat templates and Loom `llm_config.json`
 *   (Lemonade does not expose the template; lemonade-sdk/lemonade#3644).
 *   Restrict or remap per-model in `models.json` if needed.
 * - `cost` is derived from `/v1/models` `cost_input_per_million` /
 *   `cost_output_per_million` when present and positive; falls back to
 *   zero when the server does not report per-token pricing.
 * - `compat.supportsDeveloperRole` is `false` because Lemonade expects a
 *   `"system"` role (not `"developer"`).
 * - `compat.supportsStore` is `false` — local servers don't support OpenAI's
 *   persistent memory / store feature.
 * - `compat.supportsReasoningEffort` is deliberately not set — the fork's
 *   `getCompat` and pi-ai's `detectCompat` (escape-hatch backend) both resolve
 *   an omitted value to `true`, which the default `openai` thinking format
 *   needs in order to send `reasoning_effort`.
 * - `compat.maxTokensField` is `"max_tokens"` because Lemonade accepts it for
 *   both `/completions` and `/chat/completions`.
 *
 * All numeric fields (`contextWindow`, `maxTokens`) can be overridden per-model
 * or provider-wide via `models.json` `modelOverrides`.
 */
export function toModel(
	m: LemonadeModel,
	config: LemonadeConfig = readConfig({}),
	opts?: { assumeThinking?: boolean },
): Model<"openai-completions"> {
	const cw = m.contextLength ?? m.max_context_window;
	// Treat a missing or non-positive value as absent: a value of
	// 0 would otherwise zero out `contextWindow` and the output cap.
	const ctx = !cw || cw <= 0 ? config.contextWindow : cw;

	// Cost rates from /v1/models; cloud models carry them, local models do not.
	const costRates = lemonadeCostRates(m);

	// Reasoning detection: the `thinking` capability is the per-model
	// signal. The catalog-level `assumeThinking` (set by `discoverModels`
	// when no model in the whole catalog reports `thinking` — the server
	// is assumed to predate the capability) keeps the legacy `true`
	// default on every model; a server that never emits the capability
	// must not strip the thinking toggle from every model. Models without
	// capability data (the `discovery-failed` placeholder) also keep the
	// legacy default.
	//
	// Builtin-models family fallback: the catalog labels only some
	// thinking-capable models as `reasoning` (mostly the GGUF variants of
	// families whose vLLM variants are labelled), so an id of a builtin
	// model in a family with a verified working toggle
	// (`isBuiltinModelsThinkingFamily`, see builtin-models-heuristics.ts) also gets the
	// selector — the matching `thinkingFormat` hint is already in `compat`
	// below. A `models.json`
	// `reasoning` override always wins.
	const reasoning =
		opts?.assumeThinking === true
			? true
			: (m.capabilities?.includes("thinking") ?? true) ||
				isBuiltinModelsThinkingFamily(m.id, m.recipe);

	// Builtin-models compat hints (id heuristics from the fetched
	// builtin-models chat templates — see builtin-models-heuristics.ts). `models.json` compat
	// overrides applied later by pi always win.
	const hints = builtinModelsCompatHints(m.id, m.recipe);

	return {
		id: m.id,
		name: sanitizeModelId(m.id),
		api: "openai-completions",
		provider: config.provider,
		baseUrl: config.baseUrl + "/v1",
		// Explicit `chat` type (pi-ai 1.x added `type` to the Model surface;
		// chat is the default, but stating it future-proofs mixed catalogs
		// once image/classifier models can appear).
		type: "chat",
		reasoning,
		...(reasoning && {
			// Default: only off and medium are exposed — the built-in
			// llama.cpp provider restricts its thinking models the same way
			// (local templates understand at most a boolean or a few levels).
			// `off: "none"` deliberately deviates from the built-in
			// provider's `off: "off"`: the `openai` format sends the map
			// value on the wire as `reasoning_effort`, and llama.cpp
			// accepts none/minimal/low/medium/high — `none` is the hard
			// disable, `off` is not a valid value. The `qwen-chat-template`
			// format never reads the map (it sends the `enable_thinking`
			// boolean), so the value is inert there.
			//
			// Builtin models whose templates/cards accept a graded effort
			// or whose Loom cards are always-on get a per-model map from
			// `builtinModelsThinkingLevelMap(id, recipe)` instead.
			thinkingLevelMap:
				builtinModelsThinkingLevelMap(m.id, m.recipe) ?? {
					off: "none",
					minimal: null,
					low: null,
					medium: "medium",
					high: null,
					xhigh: null,
				},
		}),
		input: m.capabilities?.includes("vision")
			? ["text", "image"]
			: ["text"],
		cost: costRates,
		contextWindow: ctx,
		maxTokens: Math.max(1, Math.min(config.maxOutputTokens, ctx)),
		compat: {
			supportsDeveloperRole: false,
			supportsStore: false,
			// supportsReasoningEffort is deliberately omitted — it resolves to
			// true (the default `openai` thinking format needs it to send
			// `reasoning_effort`).
			maxTokensField: "max_tokens",
			...(hints?.thinkingFormat !== undefined && {
				thinkingFormat: hints.thinkingFormat,
			}),
			...(hints?.chatTemplateKwargs !== undefined && {
				chatTemplateKwargs: hints.chatTemplateKwargs,
			}),
		},
	};
}

/** The single model registered when discovery fails — keeps the provider alive. */
export function fallbackModels(
	config: LemonadeConfig = readConfig({}),
): Model<"openai-completions">[] {
	return [toModel({ id: "discovery-failed", downloaded: true }, config)];
}

// ── Ollama-compatible /api/show (mandatory capability source) ────────────────
//
// Lemonade Server exposes an Ollama-compatible POST /api/show endpoint in
// addition to its OpenAI-compatible GET /v1/models. While /v1/models gives us
// model ids, download status, and a `max_context_window` hint, only /api/show
// reports the model's `capabilities` — the authoritative signal for whether a
// model is a chat-completion LLM (it must report both `"completion"` and
// `"tools"`) versus an image, embedding, or transcription model.
//
// /api/show is therefore **mandatory**: every downloaded model is queried, and
// a model that does not report both capabilities is excluded. A per-model
// failure (non-2xx, parse error, network error) leaves `capabilities` unset,
// which means the model is excluded — if all models fail the endpoint is
// effectively unavailable and discovery degrades to the fallback model.
//
// /api/show also carries the authoritative context length
// (`model_info["<id>.context_length"]`), which takes priority over
// `max_context_window` from /v1/models.

/** Ollama-compatible /api/show response. */
interface OllamaShowResponse {
	capabilities?: string[];
	model_info?: Record<string, unknown>;
}

/** Result extracted from a single /api/show response. */
interface OllamaShowResult {
	capabilities?: string[];
	contextLength?: number;
}

/** `GET /v1/health` response — used to determine loaded and pinned models.
 *  Only the fields needed for discovery are typed here. */
interface HealthResponse {
	all_models_loaded?: HealthModel[];
}

/** One loaded model from `/v1/health` `all_models_loaded`. */
interface HealthModel {
	model_name: string;
	/** May be omitted by the server; a missing field means "loaded but not
	 *  pinned" (the entry is in `all_models_loaded`), never "not loaded". */
	pinned?: boolean;
	last_use?: number;
	recipe?: string;
}

/** A `fetch` bound to one path of the discovery server: adds the bearer token,
 *  the per-request timeout, and the composed abort signal (caller signal +
 *  discovery deadline), so every request in a pass shares one budget and one
 *  cancellation source instead of starting its own timer. */
type DiscoveryFetch = (path: string, init?: RequestInit) => Promise<Response>;

/** Compose an outer signal (pi's cancellation, or the discovery deadline) with
 *  a timeout. The outer reason wins; otherwise the timeout aborts with an
 *  explicit `Error` so the fallback reason names the request that hung.
 *  `dispose()` must run when the request finishes — otherwise the timer keeps
 *  the process alive for the rest of its delay. */
function composeSignal(
	external: AbortSignal | undefined,
	timeoutMs: number,
	label: string,
): { signal: AbortSignal; dispose: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	const onExternalAbort = () => {
		controller.abort(
			external?.reason instanceof Error
				? external.reason
				: new Error(`${label} cancelled`),
		);
	};
	if (external?.aborted) onExternalAbort();
	else external?.addEventListener("abort", onExternalAbort, { once: true });
	return {
		signal: controller.signal,
		dispose: () => {
			clearTimeout(timer);
			external?.removeEventListener("abort", onExternalAbort);
		},
	};
}

/** Enrich models with `pinned` status from `GET /v1/health`. Models that
 *  appear in `all_models_loaded` get their `pinned` flag attached.
 *  On ordinary failure the health endpoint is treated as unavailable and
 *  models retain `pinned: undefined`. An abort (pi's cancellation or the
 *  discovery deadline) is re-thrown, like `fetchOllamaShow`: health runs in
 *  parallel with the `/api/show` pass, so a swallowed abort here could let an
 *  aborted discovery resolve with a catalog (capabilities already complete,
 *  final `throwIfAborted` already passed) instead of failing the pass. */
async function fetchHealthEnrichment(
	models: LemonadeModel[],
	fetchUrl: DiscoveryFetch,
	signal?: AbortSignal,
): Promise<LemonadeModel[]> {
	try {
		const res = await fetchUrl("/v1/health");
		if (!res.ok) return models;
		const payload = (await res.json()) as HealthResponse;
		const loadedModels = payload.all_models_loaded ?? [];
		// Build a map of model_name → { pinned, recipe } from health.
		const healthMap = new Map(loadedModels.map((m) => [m.model_name, m]));
		return models.map((m) => {
			const health = healthMap.get(m.id);
			if (health) {
				return {
					...m,
					// In `all_models_loaded` means loaded; a missing `pinned` field
					// defaults to loaded-but-not-pinned. `undefined` stays reserved
					// for "not in health at all" (the downloaded sort groups).
					pinned: health.pinned ?? false,
					last_use: m.last_use ?? health.last_use,
					recipe: m.recipe ?? health.recipe,
				};
			}
			return m;
		});
	} catch (err) {
		// A cancelled pass must surface: swallowing the abort would resolve the
		// whole discovery with a catalog enriched from a request the caller
		// already cancelled. Ordinary failures stay graceful (best-effort).
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : err;
		}
		return models;
	}
}

/** Sort models by priority: pinned → loaded → downloaded (non-cloud recipe) → downloaded (cloud recipe).
 *
 *  Priority groups:
 *  1. pinned (pinned === true) — highest priority, sorted by decreasing last_use.
 *  2. loaded (in health's all_models_loaded but pinned === false) — sorted by decreasing last_use.
 *  3. downloaded with recipe !== "cloud" — local models not currently loaded, case-insensitive sort by id.
 *  4. downloaded with recipe === "cloud" — cloud models, lowest priority, case-insensitive sort by id.
 *
 *  Models not found in health (pinned === undefined) are treated as downloaded.
 */
function sortModels(models: LemonadeModel[]): LemonadeModel[] {
	function groupPriority(m: LemonadeModel): number {
		if (m.pinned === true) return 0;
		if (m.pinned === false) return 1; // loaded but not pinned
		// Not in health — downloaded, sort by recipe
		const recipe = (m.recipe ?? "").toLowerCase();
		if (recipe === "cloud") return 3;
		return 2;
	}

	return [...models].sort((a, b) => {
		const ga = groupPriority(a);
		const gb = groupPriority(b);
		if (ga !== gb) return ga - gb;
		// Pinned or loaded groups: sort by decreasing last_use (most recent first).
		if (ga < 2) {
			const aLast = a.last_use ?? 0;
			const bLast = b.last_use ?? 0;
			return bLast - aLast;
		}
		// Downloaded groups: case-insensitive sort by id.
		return a.id.toLowerCase().localeCompare(b.id.toLowerCase());
	});
}

const OLLAMA_CONCURRENCY = 5;

/** Find the context length inside an Ollama model_info object by looking for
 *  a *.context_length key with a positive numeric value. Returns undefined
 *  when absent or non-positive. */
function extractOllamaContextLength(
	modelInfo: Record<string, unknown> | undefined,
): number | undefined {
	if (!modelInfo) return undefined;
	for (const [key, value] of Object.entries(modelInfo)) {
		if (!key.endsWith(".context_length")) continue;
		const num = Number(value);
		if (Number.isFinite(num) && num > 0) return num;
	}
	return undefined;
}

/** Fetch capabilities and context length for a single model from /api/show.
 *  Returns undefined on any failure (non-ok status, parse error, etc.)
 *  so the caller excludes the model — /api/show is the source of truth
 *  for capability, and a missing response means the capabilities are
 *  unknown, which is treated as non-completion-capable. An abort is re-thrown
 *  so a half-queried catalog is never published. */
async function fetchOllamaShow(
	fetchUrl: DiscoveryFetch,
	modelId: string,
	signal?: AbortSignal,
): Promise<OllamaShowResult | undefined> {
	try {
		const res = await fetchUrl("/api/show", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: modelId, verbose: true }),
		});
		if (!res.ok) return undefined;
		const payload = (await res.json()) as OllamaShowResponse;
		return {
			capabilities: payload.capabilities,
			contextLength: extractOllamaContextLength(payload.model_info),
		};
	} catch (err) {
		// A cancelled pass must surface: a half-queried catalog would otherwise
		// be published as if it were complete. Other failures stay per-model.
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : err;
		}
		return undefined;
	}
}

/** Query /api/show for every model in the list and attach each model's
 *  `capabilities` and `contextLength`. Models are processed in bounded-
 *  parallel batches. Per-model failures leave `capabilities` unset (the
 *  model is later excluded by `isChatCompletionLLM`). Throws only when the
 *  discovery `signal` aborts — a partially-queried catalog must not be
 *  published as if it were complete. */
/** Deployment-mode labels from the `/v1/models` `labels` field (Lemonade docs,
 *  "Model Labels"): exactly one per model names which backend endpoint the
 *  model is routed to. Only `chat` models can qualify for registration. */
const DEPLOYMENT_LABELS = new Set([
	"chat",
	"transcription",
	"embeddings",
	"embedding", // legacy alias accepted by the server
	"reranking",
	"reranker", // legacy alias accepted by the server
	"image",
	"tts",
	"audio-generation",
	"classification",
	"classifier", // legacy alias accepted by the server
	"3d",
	"video",
]);

/** Recipes whose documented default deployment mode (used when a model
 *  declares no deployment label at all) is NOT chat: sd-cpp → image,
 *  whispercpp → transcription, kokoro → tts, thenoise → video. An unknown
 *  recipe defaults to "might be chat" — the pre-filter probes rather than
 *  skips. */
const NON_CHAT_DEFAULT_RECIPES = new Set([
	"sd-cpp",
	"whispercpp",
	"kokoro",
	"thenoise",
]);

/** Label pre-filter: can this entry be ruled out as a
 *  chat-completions candidate from its `/v1/models` labels alone, so the
 *  mandatory `/api/show` probe can be skipped? Conservative by design —
 *  `/api/show` stays the capability + context-length authority and the
 *  fallback when labels are absent (older servers degrade to
 *  probe-everything). A model is skipped only when it provably cannot
 *  qualify: a non-chat deployment mode (explicit label, or a recipe whose
 *  documented default is non-chat) AND no `tool-calling` characteristic.
 *  Missing labels alone never exclude a model. */
function cannotQualifyViaLabels(m: LemonadeModel): boolean {
	const labels = m.labels;
	if (!Array.isArray(labels) || labels.length === 0) return false;
	const hasDeploymentLabel = labels.some((l) => DEPLOYMENT_LABELS.has(l));
	const chatClass = hasDeploymentLabel
		? labels.includes("chat")
		: !NON_CHAT_DEFAULT_RECIPES.has(m.recipe ?? "");
	if (chatClass) return false; // might qualify — probe (/api/show decides)
	// Not a chat deployment, but the conjunction of both conditions keeps any
	// model that carries `tool-calling` in the probe set (never exclude on
	// labels alone beyond the provable non-chat case).
	return !labels.includes("tool-calling");
}

async function fetchOllamaCapabilities(
	models: LemonadeModel[],
	fetchUrl: DiscoveryFetch,
	signal?: AbortSignal,
): Promise<LemonadeModel[]> {
	if (models.length === 0) return models;
	const enriched = models.map((m) => ({ ...m }));
	for (let i = 0; i < enriched.length; i += OLLAMA_CONCURRENCY) {
		// Aborted (pi cancelled, or the discovery deadline elapsed) — stop before
		// spending another batch on a server that is not going to answer.
		throwIfAborted(signal);
		const batch = enriched.slice(i, i + OLLAMA_CONCURRENCY);
		const results = await Promise.allSettled(
			batch.map((m) => fetchOllamaShow(fetchUrl, m.id, signal)),
		);
		for (let j = 0; j < results.length; j++) {
			const result = results[j];
			// Aborts are the only rejections `fetchOllamaShow` produces; anything
			// else stays a per-model miss.
			if (result.status === "rejected") throw result.reason;
			if (result.value !== undefined) {
				batch[j].capabilities = result.value.capabilities;
				batch[j].contextLength = result.value.contextLength;
			} else {
				// The probe failed — the model is excluded, but this is *not* evidence
				// that the server has nothing usable (see `_showFailed`).
				batch[j]._showFailed = true;
			}
		}
	}
	// The last batch can abort mid-flight; check again so the caller falls back
	// instead of publishing a catalog with unqueried models.
	throwIfAborted(signal);
	return enriched;
}

/** Throw the signal's own reason when aborted, so the fallback message names
 *  the real cause (deadline vs. cancellation). */
function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	throw signal.reason instanceof Error
		? signal.reason
		: new Error("discovery was cancelled");
}

// ── discovery ────────────────────────────────────────────────────────────────

/**
 * Fetch and map the server's downloaded model list.
 *
 * 1. `GET /v1/models` — collect downloaded models.
 * 2. `GET /v1/health` — enrich with `pinned` status from loaded models.
 * 3. `POST /api/show` (mandatory) — attach `capabilities` and `contextLength`.
 * 4. Filter by `completion`+`tools` capability, sort, map to pi `Model` objects.
 *
 * Models are sorted: pinned → loaded → downloaded (non-cloud recipe) →
 * downloaded (cloud recipe), each group case-insensitive sorted by id.
 *
 * Resolves to `{ models, error }` rather than rejecting: a discovery failure
 * degrades to `fallbackModels()` and never takes pi's startup down.
 *
 * The whole pass shares one budget and one cancellation source: every request
 * (`/v1/models`, `/v1/health`, every `/api/show`) is bounded by
 * `config.timeoutMs` **and** by an overall `config.discoveryTimeoutMs` deadline,
 * and `signal` (pi's refresh cancellation) aborts all of them — including
 * batches of `/api/show` that have not started yet. A server that accepts
 * connections but never answers therefore costs the deadline, not
 * `timeoutMs × ceil(models / 5)`. Aborting mid-pass degrades to the fallback
 * catalog rather than publishing a partially-queried one.
 */
export async function discoverModels(
	config: LemonadeConfig,
	fetchImpl: typeof fetch = fetch,
	signal?: AbortSignal,
	// optional bearer key from the `/login lemonade` credential, so discovery
	// authenticates with the same key live requests use (not just config/env).
	credentialKey?: string,
): Promise<{
	models: Model<"openai-completions">[];
	/** Native classifier models (SystemOne / zero-shot / fixed) and the chat
	 *  overlay. Discovery is label-driven; `/api/show` is never used for
	 *  classifier capabilities or context. */
	classifiers: LemonadeClassifierModel[];
	/** Native image models (API image models + Omni chat-image collections).
	 *  Built from the raw `/v1/models` entries + health; `/api/show` is never
	 *  used for image capabilities, so they survive a chat `/api/show`
	 *  failure. */
	images: LemonadeImageModel[];
	/** Transport/HTTP/parse failure — the caller keeps the `discovery-failed` model. */
	error?: string;
	/** The server answered but has nothing usable: `"no-downloaded"` when no
	 *  model is downloaded, `"no-capable"` when none reports `completion` +
	 *  `tools`. An honest empty catalog (`models: []`), not a failure — callers
	 *  must publish it, not keep a stale list. */
	empty?: "no-downloaded" | "no-capable";
}> {
	let entries: LemonadeModel[];
	let rawEntries: LemonadeModel[] = [];
	let healthEnriched: LemonadeModel[] = [];
	let showEnriched: LemonadeModel[] = [];
	let classifierModels: LemonadeClassifierModel[] = [];
	let imageModels: LemonadeImageModel[] = [];
	const deadline = composeSignal(
		signal,
		config.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
		"discovery",
	);
	const bearer = credentialKey ?? config.apiKey;
	/** One discovery request: shared bearer header, per-request timeout, and the
	 *  composed caller/deadline signal — instead of each request starting its own
	 *  timer and ignoring pi's cancellation. */
	const fetchUrl: DiscoveryFetch = async (path, init) => {
		const scope = composeSignal(
			deadline.signal,
			config.timeoutMs,
			`discovery request ${path}`,
		);
		try {
			return await fetchImpl(`${config.baseUrl}${path}`, {
				...init,
				headers: {
					...((init?.headers ?? {}) as Record<string, string>),
					Authorization: `Bearer ${bearer}`,
				},
				signal: scope.signal,
			});
		} finally {
			scope.dispose();
		}
	};

	try {
		const res = await fetchUrl("/v1/models");
		if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

		const payload = (await res.json()) as { data?: unknown };
		// A 200 whose body is not a models payload (a proxy error page, a
		// misrouted response) is a failure, not "no downloaded models" —
		// treating it as empty would tell the user to download a model from a
		// server that is not answering with a model list at all.
		if (!Array.isArray(payload?.data)) {
			throw new Error("/v1/models response is malformed (data is not an array)");
		}
		entries = payload.data.filter(
			(m): m is LemonadeModel =>
				m !== null &&
				typeof m === "object" &&
				typeof (m as LemonadeModel).id === "string" &&
				(m as LemonadeModel).id.length > 0 &&
				(m as LemonadeModel).downloaded === true, // only locally-present models
		);
		rawEntries = entries;
		// The server answered successfully — an empty catalog is the honest state,
		// not a transport failure. Reporting it as one would make `refreshModels`
		// keep the last-known-good list forever, so deleting every model could
		// never clear pi's catalog.
		if (entries.length === 0) {
			return {
				models: [],
				classifiers: [],
				images: [],
				empty: "no-downloaded",
			};
		}

		// 2. Fetch /v1/health to enrich with pinned status, and query
		//    /api/show for capabilities — both in parallel.
		//    Health failure is graceful (pinned stays undefined → sorted last).
		//    The /api/show probe set is pre-filtered by the cheap `/v1/models`
		//    labels oracle: entries that provably
		//    cannot qualify are never probed; everything else — including every
		//    label-less entry on an older server — is probed as before, and
		//    `/api/show` remains the authority that decides inclusion.
		const candidates = entries.filter((m) => !cannotQualifyViaLabels(m));
		[healthEnriched, showEnriched] = await Promise.all([
			fetchHealthEnrichment(entries, fetchUrl, deadline.signal),
			fetchOllamaCapabilities(candidates, fetchUrl, deadline.signal),
		]);
		const healthById = new Map(healthEnriched.map((h) => [h.id, h]));
		classifierModels = toClassifierModels(
			rawEntries,
			healthEnriched,
			showEnriched,
			config,
		);
		// Image models are built from the raw entries + health only: `/api/show`
		// is not an image capability source, so a chat probe failure must not
		// remove them.
		imageModels = toImageModels(rawEntries, healthEnriched, config);
		entries = showEnriched.map((showEntry) => {
			const healthEntry = healthById.get(showEntry.id);
			return {
				...showEntry,
				pinned: healthEntry?.pinned,
				// `last_use` only arrives on the health payload, and `showEntry`
				// comes from the pre-health entries — dropping it here made the
				// pinned/loaded groups sort by `/v1/models` order instead of recency.
				last_use: showEntry.last_use ?? healthEntry?.last_use,
				recipe: showEntry.recipe ?? healthEntry?.recipe,
			};
		});

		// 3. Keep only models whose /api/show reports both "completion" and
		//    "tools" capabilities.
		entries = entries.filter((m) => isChatCompletionLLM(m));
		if (entries.length === 0) {
			// Distinguish "nothing usable on a healthy server" from "we could not
			// probe everything": a failed /api/show is not evidence of incapability —
			// the unprobed model may be the user's only chat model, and an
			// honest-empty classification would clear (and persist) the catalog while
			// reporting an info notice that never says "failed". A persistently
			// failing probe (corrupt model metadata server-side, a server bug) would
			// then hide that model with no signal at all. So ANY failed probe keeps
			// this a discovery failure (startup registers `discovery-failed`, a
			// refresh keeps the last-known-good catalog instead of clearing it), with
			// a truthful message: a fully broken /api/show ("every downloaded
			// model") is distinguished from a per-model failure ("K of N", naming
			// the failed models — what a user needs to fix the server). Only when
			// every probe succeeded and none of the models is chat-capable is the
			// empty catalog honest.
			const failed = showEnriched.filter((m) => m._showFailed);
			if (failed.length > 0) {
				const total = showEnriched.length;
				const scope =
					failed.length === total
						? "every downloaded model"
						: `${failed.length} of ${total} downloaded models`;
				const names =
					failed
						.slice(0, 5)
						.map((m) => m.id)
						.join(", ") +
					(failed.length > 5 ? `, +${failed.length - 5} more` : "");
				throw new Error(
					`/api/show failed for ${scope}` +
						(failed.length < total
							? ` (${names}) — the remaining models report no chat capabilities`
							: " (no capabilities could be determined)"),
				);
			}
			return {
				models: [],
				classifiers: classifierModels,
				images: imageModels,
				empty: "no-capable",
			};
		}

		// 4. Sort: pinned → loaded → downloaded (non-cloud) → downloaded (cloud).
		entries = sortModels(entries);
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		const fallbackClassifiers =
			classifierModels.length > 0
				? classifierModels
				: rawEntries.length > 0
					? toClassifierModels(
							rawEntries,
							healthEnriched,
							showEnriched,
							config,
						)
					: [];
		const fallbackImages =
			imageModels.length > 0
				? imageModels
				: rawEntries.length > 0
					? toImageModels(rawEntries, healthEnriched, config)
					: [];
		return {
			models: fallbackModels(config),
			classifiers: fallbackClassifiers,
			images: fallbackImages,
			error: reason,
		};
	} finally {
		// The deadline timer is ref'd: leaving it running would keep the process
		// (or a test runner) alive for the rest of the budget after discovery ends.
		deadline.dispose();
	}

	// A server that reports the `thinking` capability for no model in the
	// catalog is assumed to predate it (the capability is label-derived
	// server-side; older builds never emit it) — keep the legacy `true`
	// default rather than stripping the thinking toggle from every model.
	const assumeThinking = !entries.some((m) => m.capabilities?.includes("thinking"));
	const models = entries.map((m) => toModel(m, config, { assumeThinking }));
	return { models, classifiers: classifierModels, images: imageModels };
}

// ── credential resolution ────────────────────────────────────────────────────

/** Resolve the API key for live API requests (not model discovery).
 *
 * Priority:
 * 1. `auth.json` entry (via `/login lemonade`) — `credential.key`
 * 2. `LEMONADE_ADMIN_API_KEY` — the Lemonade CLI treats a non-empty admin
 *    key as an override of the API key (src/cpp/cli/main.cpp), and the
 *    server accepts it on regular `/v1` endpoints too
 * 3. `LEMONADE_API_KEY` from the injected `AuthContext.env` (read in `resolve`)
 * 4. `process.env` (same admin-over-api precedence; non-Node host fallback)
 * 5. Placeholder (ignored by the server when no auth is configured)
 *
 * Env-var-derived values are trimmed — a padded key would not match the
 * server's stored value, and a whitespace-only value is treated as unset.
 * The stored `credential.key` is used verbatim.
 */

/** Trim an env-var-derived API key; whitespace-only values count as unset. */
function cleanEnvKey(value?: string): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * The server URL stored by a previous `/login lemonade` (auth.json on disk).
 *
 * `login()` does not receive the current credential (only `check`/`resolve`
 * do), so the saved candidate is read from pi's credential store: `auth.json`
 * in the agent directory (`PI_CODING_AGENT_DIR`, or `~/.pi/agent` by
 * default). Only the URL is read — never the key. A missing or malformed
 * file, or a stored value that no longer parses, yields `undefined` rather
 * than breaking the login.
 */
async function readSavedServerUrl(provider: string): Promise<string | undefined> {
	try {
		const procEnv = (
			(globalThis as { process?: NodeJS.Process }).process?.env as Record<
				string,
				string | undefined
			>
		) ?? {};
		const dir = agentDir(procEnv);
		const file = JSON.parse(
			await readFile(path.join(dir, "auth.json"), "utf8"),
		) as Record<string, { env?: Record<string, unknown> } | undefined>;
		const value = file[provider]?.env?.LEMONADE_BASE_URL;
		if (typeof value !== "string" || !value.trim()) return undefined;
		return normalizeLemonadeServerUrl(value);
	} catch {
		return undefined;
	}
}

/** One entry of the `/login` server list. */
interface LoginCandidate {
	/** Normalized server base URL (also the select option id). */
	url: string;
	/** Where the candidate came from (shown in the label). */
	source: string;
}

/** The server base URL stored in the `/login lemonade` credential (if any).
 *  A stored value that no longer parses (written by another version, or
 *  hand-edited) falls back to the env-derived configuration instead of
 *  breaking auth. */
function credentialBaseUrl(
	credential?: { env?: Record<string, string> },
): string | undefined {
	const value = credential?.env?.LEMONADE_BASE_URL;
	if (typeof value !== "string" || !value.trim()) return undefined;
	try {
		return normalizeLemonadeServerUrl(value);
	} catch {
		return undefined;
	}
}

function resolveApiKey(
	credential?: { key?: string },
	apiKeyEnv?: string,
	adminApiKeyEnv?: string,
): {
	apiKey: string;
	source: string;
} {
	if (credential?.key) {
		return { apiKey: credential.key, source: "stored API key" };
	}
	const adminKey = cleanEnvKey(adminApiKeyEnv);
	if (adminKey) {
		return {
			apiKey: adminKey,
			source: "LEMONADE_ADMIN_API_KEY environment variable",
		};
	}
	const apiKey = cleanEnvKey(apiKeyEnv);
	if (apiKey) {
		return { apiKey, source: "LEMONADE_API_KEY environment variable" };
	}
	return {
		apiKey: PLACEHOLDER_API_KEY,
		source: "placeholder (server has no auth)",
	};
}

// ── classifier tools ─────────────────────────────────────────────────────────

const classifierDescriptorSchema = Type.Object({
	mode: Type.String(),
	labelsSource: Type.String(),
	labels: Type.Optional(Type.Array(Type.String())),
	recipe: Type.Optional(Type.String()),
	questionTypes: Type.Array(Type.String()),
	instructions: Type.String(),
	usage: Type.Boolean(),
	generatesTokens: Type.Boolean(),
	requestsPerQuestion: Type.Boolean(),
	latencyHint: Type.String(),
	costHint: Type.String(),
	modelSizeGB: Type.Optional(Type.Number()),
	loaded: Type.Optional(Type.Boolean()),
	pinned: Type.Optional(Type.Boolean()),
});

const classifierCatalogOutputSchema = Type.Object({
	classifiers: Type.Array(
		Type.Object({
			provider: Type.String(),
			id: Type.String(),
			name: Type.String(),
			api: Type.String(),
			recipe: Type.Optional(Type.String()),
			input: Type.Array(Type.String()),
			contextWindow: Type.Number(),
			cost: Type.Object({
				input: Type.Number(),
				output: Type.Number(),
				cacheRead: Type.Number(),
				cacheWrite: Type.Number(),
			}),
			lemonadeClassifier: classifierDescriptorSchema,
		}),
	),
});

const fixedLabelsParamsSchema = Type.Object({
	model: Type.String({
		description: "Fixed-label classifier model id (provider is the Lemonade provider)",
	}),
});

const fixedLabelsOutputSchema = Type.Object({
	labels: Type.Array(Type.String()),
	scores: Type.Optional(Type.Record(Type.String(), Type.Number())),
});

// ── extension factory ────────────────────────────────────────────────────────

/** Result fields needed to report classifier/image usage to the session. */
type UsageCarrier = {
	provider: string;
	model: string;
	usage?: Usage;
};

/**
 * `pi.appendUsage()` arrived in pi 1.8. Classifier/image calls made through
 * extensions/SDKs are not assistant messages, so their returned usage would
 * otherwise be missing from session totals and `/session`. Feature-detect the
 * method and never let a host-side accounting failure break the model call
 * (older pi releases have no `appendUsage`).
 *
 * Codemode calls pass `options.sessionId`; the codemode runner already
 * attaches their model usage to the nested tool result, which the session
 * counts. Skipping the append there avoids double-counting. On pi 1.7 and
 * earlier the method is absent, so the fallback is the host's own tool-result
 * accounting where available.
 */
function appendLemonadeUsage(
	pi: ExtensionAPI,
	kind: "lemonade-classifier" | "lemonade-image",
	result: UsageCarrier,
	options?: { sessionId?: string },
): void {
	if (!result.usage || options?.sessionId !== undefined) return;
	const appendUsage = pi.appendUsage;
	if (typeof appendUsage !== "function") return;
	try {
		appendUsage.call(pi, {
			kind,
			provider: result.provider,
			model: result.model,
			usage: result.usage,
		});
	} catch {
		// Usage accounting is best-effort; never fail a classifier/image call.
	}
}

export default async function (pi: ExtensionAPI) {
	const fileConfig = await readExtensionConfig();
	const config = readConfig(undefined, fileConfig);

	// The file's streamingMode, when set, fixes the backend for every
	// request — the per-request models.json header dispatch is skipped
	// (the session_start handler below notices when the two disagree).
	const fileStreamingMode = fileConfig.streamingMode;

	// Background network scan (UDP beacon + localhost/gateway probe) feeding
	// the /login candidate list. Fire-and-forget: it never blocks startup,
	// never reports, and a failed scan just means an empty list. The result
	// is kept in this closure for the life of the extension load (a /reload
	// re-runs the factory and re-scans — acceptable, like the other
	// once-per-load state here).
	//
	// Platform-gated: on macOS/Windows the beacon listener's inbound UDP
	// makes the OS firewall prompt about the node process — a bad surprise
	// at startup. The file's "startupScan" overrides the platform default
	// (true forces it on, false off); the on-demand /login scan still runs
	// on every platform.
	let scanState: { servers: ScannedServer[]; at: number } | undefined;
	if (fileConfig.startupScan ?? shouldRunStartupScan()) {
		void scanLemonadeServers({
			probeHosts: [new URL(config.baseUrl).hostname],
		}).then((result) => {
			scanState = { servers: result.servers, at: Date.now() };
		}).catch(() => {
			// a scan must never surface an error
		});
	}

	// Startup discovery targets the server stored by a previous /login (if
	// any) — the same precedence `refreshModels` (credential.env) and live
	// requests (auth.baseUrl) apply. Without this, a user logged into a
	// remote server would get the env server's catalog at startup and, on
	// hosts that never auto-refresh, keep it for the whole session. Only the
	// URL is read from auth.json — never the key; the key still resolves
	// lazily through pi's auth system, so a key-required server can still
	// fail initial discovery with HTTP 401 until the first refresh.
	const savedServerUrl = await readSavedServerUrl(config.provider);
	const discoveryBaseUrl = savedServerUrl ?? config.baseUrl;
	const discoveryConfig =
		discoveryBaseUrl === config.baseUrl
			? config
			: { ...config, baseUrl: discoveryBaseUrl };
	const initial = await discoverModels(discoveryConfig, fetch);

	// Current discovered catalog. `refreshModels` retains the last-known-good
	// list on failure and persists successful fetches through the provider store.
	let currentModels = initial.models;
	let currentImages = initial.images;
	let currentClassifiers = initial.classifiers;

	// A malformed persisted catalog entry is reported once per extension load:
	// the flag lives in this factory's closure, so it dedupes the repeated
	// refreshes within one load. A /reload re-runs the factory and re-announces
	// — acceptable, since /reload is an explicit user action.
	let storeCorruptionWarned = false;
	const warnStoreCorruption = (): void => {
		if (storeCorruptionWarned) return;
		storeCorruptionWarned = true;
		console.warn(
			`[pi-provider-lemonade] the persisted model store entry for provider ` +
				`"${config.provider}" is malformed (unreadable, or models is not an array) — ` +
				`keeping the last-known-good catalog; fix or delete the entry in ` +
				`~/.pi/agent/models-store.json`,
		);
	};

	pi.registerProvider({
		id: config.provider,
		// Plain name, no host: the name is static (set at registration), but
		// the server is chosen at /login (the credential URL overrides the
		// env base) — a host in the name goes stale the moment a different
		// server is picked, and pi uses it for the login dialog title.
		name: "Lemonade",
		baseUrl: config.baseUrl + "/v1",
		// pi 1.11 routes by these declarations even before the first model is
		// listed and after a refresh empties a catalog. They describe the
		// implementations below; display order is not a default-model recommendation.
		chatApis: ["openai-completions"],
		imageApis: [CHAT_IMAGE_API, API_IMAGE_API],
		classifierApis: [
			SYSTEM_ONE_CLASSIFIER_API,
			ZERO_SHOT_CLASSIFIER_API,
			FIXED_CLASSIFIER_API,
			CHAT_CLASSIFIER_API,
		],
		auth: {
			apiKey: {
				name: "Lemonade Server API key",
				async login(interaction): Promise<ApiKeyCredential> {
				// Candidate list: the saved credential's server (auth.json), the
				// env-derived base, and the servers found by the background scan
				// (at pi startup, or by a previous on-demand scan). The select
				// also offers an on-demand re-scan and plain URL entry. pi's
				// login select renders labels only (descriptions are dropped),
				// so the source and the reachability status are folded into
				// each label.
				const savedUrl = await readSavedServerUrl(config.provider);
				const buildCandidates = (): LoginCandidate[] => {
					const seen = new Set<string>();
					const out: LoginCandidate[] = [];
					const add = (url: string, source: string): void => {
						if (seen.has(url)) return;
						seen.add(url);
						out.push({ url, source });
					};
					if (savedUrl) add(savedUrl, "saved");
					const procEnv = (
						(globalThis as { process?: NodeJS.Process }).process?.env as
							| Record<string, string | undefined>
						| undefined
					) ?? {};
					const envSet = Boolean(
						(procEnv.LEMONADE_HOST ?? "").trim() ||
							(procEnv.LEMONADE_PORT ?? "").trim(),
					);
					add(config.baseUrl, envSet ? "LEMONADE_HOST" : "default");
					for (const s of scanState?.servers ?? [])
						add(s.origin, s.hostname ?? "scanned");
					return out;
				};
				let baseUrl: string;
				for (;;) {
					const list = buildCandidates();
					// One 1 s parallel reachability pass so the user can pick a
					// live server; the keyed probe below remains the real check.
					const statuses = await Promise.all(
						list.map((c) =>
							probeServerStatus(
								c.url,
								PROBE_TIMEOUT_MS,
								interaction.signal,
							),
						),
					);
					const choice = await interaction.prompt({
						type: "select",
						message: "Lemonade server",
						options: [
							...list.map((c, i) => ({
								id: c.url,
								label: `${c.url} (${c.source}, ${statuses[i]})`,
							})),
							{ id: SCAN_OPTION_ID, label: "Scan local network…" },
							{ id: CUSTOM_OPTION_ID, label: "Enter custom URL…" },
						],
					});
					if (choice === SCAN_OPTION_ID) {
						interaction.notify({
							// info (not progress): the login dialog renders progress
							// events as a DIM line, which is easy to miss for a 5 s
							// wait — info renders in the normal text color. No
							// duration: the beacon phase takes up to 5 s, but the
							// scan finishes as soon as the probes/sweep do when the
							// beacon cannot bind (a local Lemonade app holds the
							// port).
							type: "info",
							message: `Scanning for Lemonade servers (UDP beacon + subnet sweep)…`,
						});
							// Stacked countdown: the login dialog can only APPEND
							// lines (no update/replace API, no spinner), so tick
							// one dim progress line per second while the scan runs
							// — at most 5 lines, cleared as soon as the scan
							// settles (it usually does well before the beacon
							// window ends). progress (not info): the lines are a
							// heartbeat, not content — the appearing-line effect
							// already signals activity, and dim keeps them out of
							// the way of the info notices.
							const scanStartedAt = Date.now();
							const countdown = setInterval(() => {
								const remaining = Math.ceil(
									(DEFAULT_BEACON_MS - (Date.now() - scanStartedAt)) / 1000,
								);
								if (remaining > 0) {
									interaction.notify({
										type: "progress",
										message: `Scanning… ${remaining} s remaining`,
									});
								}
							}, 1000);
							let result;
							try {
								result = await scanLemonadeServers({
									probeHosts: [
										...(savedUrl ? [new URL(savedUrl).hostname] : []),
										new URL(config.baseUrl).hostname,
									],
									signal: interaction.signal,
								});
							} finally {
								clearInterval(countdown);
							}
						// Preserve the result: the re-shown list below (and any
						// later login this session) include the new servers.
						scanState = { servers: result.servers, at: Date.now() };
						if (result.beaconError) {
							interaction.notify({
								type: "info",
								message:
									`Beacon listening is unavailable (${result.beaconError}) — ` +
									`a local Lemonade app holds the port; the subnet sweep ` +
									`covers it.`,
							});
						}
						if (result.servers.length === 0) {
							interaction.notify({
								type: "info",
								message:
									`No Lemonade servers found — probed ` +
									`${result.probed.join(", ")}` +
									(result.swept.length
									? ` and swept ${result.swept.join(", ")}`
									: "") +
									` without response; enter a URL manually.`,
							});
						}
						continue; // re-show the refreshed list
					}
					let entered: string;
					if (choice === CUSTOM_OPTION_ID) {
						entered = await interaction.prompt({
							type: "text",
							message: "Lemonade server URL",
							placeholder: config.baseUrl,
						});
					} else if (list.some((c) => c.url === choice)) {
						entered = choice;
					} else {
						// Unknown option id (should not happen in the TUI) —
						// abort the login rather than storing a garbage URL.
						throw new Error("Login cancelled");
					}
					try {
						baseUrl = normalizeLemonadeServerUrl(
							entered.trim() ? entered : config.baseUrl,
						);
					} catch (err) {
						throw new Error(
							`Invalid Lemonade server URL: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
					break;
				}
				const key = await interaction.prompt({
					type: "secret",
					// The message names the selected server: the dialog still
					// shows the earlier candidates (a 127.0.0.1 entry among
					// them), and a key prompt without a target is ambiguous.
					message: `Lemonade API key for ${baseUrl} (leave empty if server doesn't require auth)`,
				});
				// Probe (warn-and-save): the server may be down at login time,
				// and the pre-URL login stored the key unprobed — a failed
				// probe reports but does not abort the login.
				try {
					const res = await fetch(`${baseUrl}/v1/models`, {
						headers: {
							Authorization: `Bearer ${key.trim() || PLACEHOLDER_API_KEY}`,
						},
						signal: AbortSignal.any([
							interaction.signal,
							AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
						]),
				});
					if (!res.ok) throw new Error(`HTTP ${res.status}`);
				} catch (err) {
					if (!interaction.signal.aborted) {
						interaction.notify({
							type: "info",
							message:
								`Lemonade server at ${baseUrl} is not reachable yet ` +
								`(${err instanceof Error ? err.message : String(err)}) — storing the configuration anyway.`,
						});
					}
				}
				return {
					type: "api_key",
					key: key || PLACEHOLDER_API_KEY,
					env: { LEMONADE_BASE_URL: baseUrl },
				};
			},
				async resolve({ ctx, credential }): Promise<AuthResult | undefined> {
					// read the key through the injected AuthContext.env DI surface
					// (works in browsers and Node test harnesses), keeping process.env
					// only as a fallback for non-Node hosts.
					const [apiKeyEnv, adminApiKeyEnv] = await Promise.all([
						ctx.env("LEMONADE_API_KEY"),
						ctx.env("LEMONADE_ADMIN_API_KEY"),
					]);
					const procEnv = (
						(globalThis as { process?: NodeJS.Process }).process?.env as Record<
							string,
							string | undefined
						>
					);
					const resolved = resolveApiKey(
						credential,
						apiKeyEnv ?? procEnv?.LEMONADE_API_KEY,
						adminApiKeyEnv ?? procEnv?.LEMONADE_ADMIN_API_KEY,
					);
					// The credential's server URL (stored by /login) overrides the
					// env-derived base for live requests: pi's applyAuth replaces
					// model.baseUrl with auth.baseUrl before the provider is called,
					// and the OpenAI client dials model.baseUrl. It is returned only
					// when the credential carries one — always returning the env base
					// would clobber a per-model models.json baseUrl override.
					const credentialUrl = credentialBaseUrl(credential);
					// `AuthResult.auth.apiKey` is what pi attaches to requests as
					// Authorization: Bearer <key>. The key must be nested under `auth`,
					// not returned at the top level of the result.
					return {
						auth: {
							apiKey: resolved.apiKey,
							...(credentialUrl ? { baseUrl: `${credentialUrl}/v1` } : {}),
						},
						// The URL must ALSO ride in `env`: pi's post-login catalog
						// refresh rebuilds the refresh credential from
						// `result.auth.apiKey` + `result.env` only (auth.baseUrl is
						// not part of it) — without this, the refresh after /login
						// discovers from the env base (the local server) instead of
						// the server that was just logged in.
						...(credentialUrl ? { env: { LEMONADE_BASE_URL: credentialUrl } } : {}),
						source: resolved.source,
					};
				},
			},
		},
		getModels: () => currentModels,
		getAllModels: () => [...currentModels, ...currentImages, ...currentClassifiers],
		generateImages: async (model, context, options) => {
			const result = await generateLemonadeImages(model, context, options);
			appendLemonadeUsage(pi, "lemonade-image", result, options);
			return result;
		},
		classify: async (model, context, options) => {
			const result = await classifyLemonadeClassifier(model, context, options);
			appendLemonadeUsage(pi, "lemonade-classifier", result, options);
			return result;
		},
		/** Live re-discovery: pi calls this during model refresh and /reload,
		 *  so new downloads appear without a process restart. On a discovery
		 *  failure the last-known-good catalog is retained (the restore phase
		 *  above already published it) and the error is THROWN — pi records it
		 *  and shows its standard "using cached models" warning (the built-in
		 *  dynamic providers do the same: llama.cpp's refreshModels throws on
		 *  a server-down list). A reachable-but-empty server is not a failure:
		 *  it publishes an honest empty catalog.
		 *
		 *  Uses the pi 0.84+ contract (read-only `context.stored` snapshot +
		 *  generation-checked `context.publish()`); pi 0.83 runtime support
		 *  (context.store.read/write) was dropped — the publish transaction is
		 *  the only persistence path. */
		async refreshModels(
			this: void,
			context: RefreshModelsContext,
		): Promise<void> {
			// Restore from persisted catalog. A corrupted entry (hand-edited or
			// truncated models-store.json) must not throw out of the refresh:
			// keep the last-known-good catalog and report the bad entry once.
			// `context.stored` is a read-only ModelsStoreEntry snapshot.
			const storedModels = context.stored?.models;
			if (Array.isArray(storedModels)) {
				const restoredChat = storedModels.filter(
					(m): m is Model<"openai-completions"> =>
						m.provider === config.provider && m.api === "openai-completions",
				);
				const restoredClassifiers = storedModels.filter(
					(m): m is LemonadeClassifierModel =>
						m.provider === config.provider && isLemonadeClassifierModel(m),
				);
				const restoredImages = storedModels.filter(
					(m): m is LemonadeImageModel =>
						m.provider === config.provider && isLemonadeImageModel(m),
				);
				if (
					!(await context.publish({
						update: () => {
							currentModels = restoredChat;
							// Keep the live initial classifier/image catalog when an older
							// stored entry has no models of that type; a later network
							// refresh publishes the authoritative list (including an empty
							// one after deletion).
							if (restoredClassifiers.length > 0) {
								currentClassifiers = restoredClassifiers;
							}
							if (restoredImages.length > 0) {
								currentImages = restoredImages;
							}
						},
					}))
				)
					return;
			} else if (context.stored) {
				warnStoreCorruption();
			}

			if (!context.allowNetwork || context.signal?.aborted) return;

			// Thread the `/login lemonade` credential into discovery: the bearer
			// authenticates the refresh requests, and the stored server URL (if
			// any) overrides the env-derived base — the same precedence live
			// requests get through `auth.baseUrl`.
			const credential =
				context.credential?.type === "api_key" ? context.credential : undefined;
			const credentialUrl = credentialBaseUrl(credential);
			// pi-ai 1.2.0 added `RefreshModelsContext.baseUrl`
			// — the registered provider base URL including overrides that wrappers or
			// models.json `providers.lemonade.baseUrl` apply OUTSIDE this extension.
			// pi-ai fills it from the registered provider object, whose baseUrl is
			// `config.baseUrl + "/v1"` (the live-request dial base), so the raw value
			// ALWAYS carries the `/v1` API suffix. Discovery builds its own `/v1/...`
			// paths, so the value is normalized (trailing `/v1` stripped) before the
			// comparison; comparing raw made our own baseUrl look like an override and
			// dialled `<base>/v1/v1/models` (404) — every /model // /reload refresh
			// failed with pi's "Could not refresh lemonade; showing cached models."
			// An override (normalized) must not be silently overridden by a stale
			// saved `/login` credential URL. Precedence: normalized override, then
			// saved credential URL, then the env-derived config. Credential-URL
			// per-model baseUrl behaviour is unchanged.
			let overrideUrl: string | undefined;
			if (typeof context.baseUrl === "string" && context.baseUrl.length > 0) {
				try {
					const normalized = normalizeLemonadeServerUrl(context.baseUrl);
					if (normalized !== config.baseUrl) overrideUrl = normalized;
				} catch {
					// An unparseable override is ignored: discovery falls back to the
					// credential/env base instead of failing the whole refresh.
				}
			}
			const discoveryBaseUrl = overrideUrl ?? credentialUrl ?? config.baseUrl;
			const discoveryConfig = { ...config, baseUrl: discoveryBaseUrl };
			const { models, classifiers, images, error } = await discoverModels(
				discoveryConfig,
				fetch,
				context.signal,
				credential?.key,
			);
			if (context.signal?.aborted) return;
			// A genuine failure keeps the last-known-good catalog (the restore
			// phase above already published it) — but THROW it, the way pi's
			// built-in dynamic providers do (llama.cpp's refreshModels has no
			// try/catch): pi records the error and the TUI shows its standard
			// "…model catalog could not be refreshed; using cached models"
			// warning. Swallowing the failure made pi treat the refresh as
			// successful, so the stale list appeared with no explanation.
			// A reachable server with nothing usable yields `models: []`
			// without an error, and that empty list is published below —
			// deleting every model really does clear pi's list.
			if (error) throw new Error(error);

			// pi persists the entry, re-checks the refresh generation, and only then
			// calls `update`. Mutating `currentModels` **inside** `update` is what
			// makes this transactional: assigning before `publish` let a refresh that
			// lost the generation race overwrite the catalog a newer refresh had just
			// published, in memory (and `update: () => { currentModels; }` was a
			// no-op expression statement, so the publish path never assigned at all).
			const published = await context.publish({
				persist: {
					models: [...models, ...images, ...classifiers],
					checkedAt: Date.now(),
				},
				update: () => {
					currentModels = models;
					currentImages = images;
					currentClassifiers = classifiers;
				},
			});
			// A newer refresh won: keep its in-memory catalog, change nothing.
			if (!published) return;
		},
		// The streaming implementation is selected by `streamingMode` in
		// pi-provider-lemonade.json (see the streaming-mode-switch section):
		// "builtin" ("openai-completions") dispatches to pi's own built-in
		// implementation — a pure pass-through, because the host passes its
		// own native context shape and its own adapter consumes it, so no
		// transcript normalization or Lemonade retry tuning applies there;
		// "extension" (default) uses this extension's fork with its Lemonade
		// error reporting. When the file does not set it, the deprecated
		// `x-pi-provider-lemonade` header decides per request. The retry
		// defaults below are defaults only — an explicit caller-supplied
		// `maxRetries` / `maxRetryDelayMs` (e.g. from Pi settings) wins.
		stream: (model, context, options) =>
			(fileStreamingMode ??
				resolveCompletionsMode(options?.headers).mode) ===
			"openai-completions"
				? hostStream(model, context, options as ProviderStreamOptions)
				: stream(model, context, {
						...options,
						maxRetries: options?.maxRetries ?? DEFAULT_MAX_RETRIES,
						maxRetryDelayMs:
							options?.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
					}),
		streamSimple: (model, context, options) =>
			(fileStreamingMode ??
				resolveCompletionsMode(options?.headers).mode) ===
			"openai-completions"
				? hostStreamSimple(model, context, options)
				: streamSimple(model, context, {
						...options,
						maxRetries: options?.maxRetries ?? DEFAULT_MAX_RETRIES,
						maxRetryDelayMs:
							options?.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
					}),
	} as Provider<"openai-completions">);

	pi.registerTool({
		name: "lemonade_classifier_catalog",
		label: "Lemonade classifier catalog",
		// Codemode/extension exposure: callable from scripts and extensions,
		// but never declared in the model's tool list (keeps user sessions
		// unpolluted by the classifier catalog surface).
		exposure: "codemode",
		description:
			"List Lemonade classifier models with their lemonadeClassifier descriptor. " +
			"Use it to inspect mode, labels, question types, instructions, usage, " +
			"generation, batching and latency/cost hints before choosing a classifier.",
		parameters: Type.Object({}),
		outputSchema: classifierCatalogOutputSchema,
		async execute() {
			const classifiers = currentClassifiers.map((model) => ({
				provider: model.provider,
				id: model.id,
				name: model.name,
				api: model.api,
				...(model.lemonadeClassifier.recipe
					? { recipe: model.lemonadeClassifier.recipe }
					: {}),
				input: [...model.input],
				contextWindow: model.contextWindow,
				cost: {
					input: model.cost.input,
					output: model.cost.output,
					cacheRead: model.cost.cacheRead,
					cacheWrite: model.cost.cacheWrite,
				},
				lemonadeClassifier: {
					...model.lemonadeClassifier,
					...(model.lemonadeClassifier.labels
						? { labels: [...model.lemonadeClassifier.labels] }
						: {}),
				},
			}));
			return {
				content: [
					{ type: "text", text: JSON.stringify({ classifiers }) },
				],
				structuredContent: { classifiers },
				details: {},
			};
		},
	});

	pi.registerTool({
		name: "lemonade_fixed_classifier_labels",
		label: "Lemonade fixed classifier labels",
		exposure: "codemode",
		description:
			"Probe a fixed-label Lemonade classifier for its label names. " +
			"Calls /v1/classify once with a neutral input and caches the labels " +
			"in the model descriptor; may load the classifier model.",
		parameters: fixedLabelsParamsSchema,
		outputSchema: fixedLabelsOutputSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const model = currentClassifiers.find(
				(candidate) => candidate.id === params.model,
			);
			const error = (
				message: string,
			): {
				content: Array<{ type: "text"; text: string }>;
				structuredContent: { labels: string[]; scores: Record<string, number> };
				details: Record<string, never>;
				isError: true;
			} => ({
				content: [{ type: "text", text: message }],
				structuredContent: { labels: [], scores: {} },
				details: {},
				isError: true,
			});
			if (!model) {
				return error(`No classifier model "${params.model}"`);
			}
			if (model.api !== FIXED_CLASSIFIER_API) {
				return error(
					`${model.id} is not a fixed-label classifier (api ${model.api})`,
				);
			}
			let apiKey = config.apiKey;
			let baseUrl = model.baseUrl;
			try {
				const auth = await ctx.modelRegistry.getProviderAuth(config.provider);
				if (auth?.auth?.apiKey) apiKey = auth.auth.apiKey;
				if (auth?.auth?.baseUrl) baseUrl = auth.auth.baseUrl;
			} catch {
				// Fall back to the configured key/base; the probe is still useful.
			}
			const probeModel: LemonadeClassifierModel = { ...model, baseUrl };
			try {
				const result = await discoverFixedClassifierLabels(probeModel, {
					apiKey,
					signal,
				});
				updateFixedClassifierLabels(model, result.labels);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								labels: result.labels,
								scores: result.scores,
							}),
						},
					],
					structuredContent: {
						labels: result.labels,
						scores: result.scores,
					},
					details: {},
				};
			} catch (err) {
				return error(err instanceof Error ? err.message : String(err));
			}
		},
	});

	// A transport failure registers the `discovery-failed` model — the model
	// name itself is the signal, so there is no separate startup notice
	// (the cause and remedy used to be warned here; the warning was removed
	// because the model already communicates the problem). An
	// empty-but-reachable server registers no models at all and reports the
	// difference, so "nothing to run" is never mistaken for "server is down".
	// Malformed configuration (e.g. an invalid port in `LEMONADE_HOST`, corrected
	// in `readConfig`) is still reported — a silently replaced port otherwise
	// looks like a "wrong server" error much later.
	const notices: string[] = [...config.warnings, ...fileConfig.warnings];
	if (initial.empty) {
		const classifierNote =
			initial.classifiers.length > 0
				? ` ${initial.classifiers.length} classifier model(s) are available to codemode and extensions.`
				: "";
		const imageNote =
			initial.images.length > 0
				? ` ${initial.images.length} image model(s) are available to codemode and extensions.`
				: "";
		notices.push(
			`Lemonade at ${discoveryBaseUrl}/v1 is reachable but has ` +
				(initial.empty === "no-capable"
					? "no model reporting the completion and tools capabilities"
					: "no downloaded models") +
				`. Registered provider "${config.provider}" with no chat models — download one and run /reload.` +
				classifierNote +
				imageNote,
		);
	}
	// When a discovery-notice handler is registered (config/file warnings or
	// an empty catalog), it registers first; the backend-switch handler
	// below registers after it (and is the only one when discovery is
	// healthy or failed without warnings).
	if (notices.length > 0) {
		const message = notices.join(" ");
		const level = initial.error ? "warning" : "info";

		let warned = false;
		pi.on(
			"session_start",
			async (_event: SessionStartEvent, ctx: ExtensionContext) => {
				if (warned) return; // session_start fires per session — warn once per extension load
				warned = true;
				if (ctx.hasUI) {
					ctx.ui.notify(`[pi-provider-lemonade] ${message}`, level);
				} else {
					// Headless: console.warn (stderr) even for info-level
					// notices — stdout may be piped to the consumer in
					// `pi -p` mode, where extra output would corrupt the
					// response, while stderr stays visible to the operator.
					console.warn(`[pi-provider-lemonade] ${message}`);
				}
			},
		);
	}

	// Streaming-mode notice + deprecation warnings (once per extension load
	// — the flag resets on /reload, which re-runs the factory). The header
	// is read from the provider's composed auth (models.json `headers`) —
	// the same value the per-request dispatch sees.
	let warnedCompletions = false;
	pi.on(
		"session_start",
		async (_event: SessionStartEvent, ctx: ExtensionContext) => {
			if (warnedCompletions) return; // session_start also fires on reload/switch
			warnedCompletions = true;
			const headerValue = await readCompletionsHeader(ctx, config.provider);
			const notify = (text: string, level: "info" | "warning") => {
				if (ctx.hasUI) {
					ctx.ui.notify(`[pi-provider-lemonade] ${text}`, level);
				} else {
					// console.warn (stderr) for both levels — see the
					// discovery-notice handler above for why.
					console.warn(`[pi-provider-lemonade] ${text}`);
				}
			};
			for (const warning of completionsWarnings(headerValue)) {
				notify(warning, "warning");
			}
			if (fileStreamingMode !== undefined) {
				const headerMode = resolveCompletionsMode({
					[COMPLETIONS_HEADER]: headerValue ?? null,
				}).mode;
				if (headerValue !== undefined && headerMode !== fileStreamingMode) {
					notify(
						`the models.json "${COMPLETIONS_HEADER}" header is ignored — "streamingMode" in ${EXTENSION_CONFIG_FILE} takes precedence`,
						"warning",
					);
				}
				if (fileStreamingMode === "openai-completions") {
					notify(
						`Streaming uses pi's built-in OpenAI-compatible backend (${EXTENSION_CONFIG_FILE} "streamingMode": "builtin").`,
						"info",
					);
				}
			} else if (headerValue !== undefined) {
				notify(
					`the models.json "${COMPLETIONS_HEADER}" header is deprecated — set "streamingMode" in ${EXTENSION_CONFIG_FILE} instead`,
					"info",
				);
				if (headerValue === "openai-completions") {
					notify(
						`Streaming uses pi's built-in OpenAI-compatible backend (models.json "${COMPLETIONS_HEADER}": "openai-completions").`,
						"info",
					);
				}
			}
		},
	);
}
