/**
 * Lemonade image generation support.
 *
 * Two image APIs are exposed to pi:
 * - `lemonade-image` for downloaded models deployed with the `image` label
 *   (`POST /v1/images/generations` and multipart `/v1/images/edits`);
 * - `lemonade-image-chat` for Omni collections (`collection.omni`), which
 *   generate images through `/v1/chat/completions`. The assistant message
 *   carries the generated images as data-URI markdown.
 *
 * Both adapters follow pi's image contract: they never throw, they return an
 * `AssistantImages` result, and provider-specific request parameters (`n`,
 * `steps`, `cfg_scale`, `seed`, `mask`, `width`, `height`) ride in
 * `options.metadata` because pi's typed `ImagesOptions` only has `size`,
 * `aspectRatio` and `metadata`. Note that pi's codemode bridge currently
 * accepts only `aspectRatio`/`size` (pi 1.7.0), so `metadata` reaches these
 * adapters through extensions and the SDK, not through codemode scripts.
 *
 * No `@earendil-works/pi-ai` subpath imports: this module only imports root
 * exports (the peer-only dependency contract).
 */

import type {
	AssistantImages,
	ImageApi,
	ImageContent,
	ImageModel,
	ImagesContext,
	ImagesOptions,
	Usage,
} from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai";

/** Image API for models served by the native image endpoints. */
export const API_IMAGE_API = "lemonade-image";
/** Image API for Omni collections served through chat completions. */
export const CHAT_IMAGE_API = "lemonade-image-chat";

export type LemonadeImageApi = typeof API_IMAGE_API | typeof CHAT_IMAGE_API;
export type LemonadeImageModel = ImageModel<LemonadeImageApi>;

/** Runtime guard used by discovery persistence restore and provider dispatch. */
export function isLemonadeImageModel(model: unknown): model is LemonadeImageModel {
	if (typeof model !== "object" || model === null) return false;
	const candidate = model as { type?: unknown; api?: unknown };
	return (
		candidate.type === "image" &&
		(candidate.api === API_IMAGE_API || candidate.api === CHAT_IMAGE_API)
	);
}

export interface CreateLemonadeImageOptions {
	id: string;
	name: string;
	api: LemonadeImageApi;
	provider: string;
	baseUrl: string;
	input: ("text" | "image")[];
	output: ("text" | "image")[];
	cost: ImageModel<ImageApi>["cost"];
}

/** Build a standard pi image model — no extension-owned descriptor fields. */
export function createLemonadeImageModel(
	options: CreateLemonadeImageOptions,
): LemonadeImageModel {
	return {
		type: "image",
		id: options.id,
		name: options.name,
		api: options.api,
		provider: options.provider,
		baseUrl: options.baseUrl,
		input: options.input,
		output: options.output,
		cost: options.cost,
	};
}

// ── shared helpers ───────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function positiveInteger(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		return undefined;
	}
	return value;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Lemonade error envelope: `{ error: { code, message } }` or `{ message }`. */
function errorBodyDetails(body: string): { code?: string; message: string } {
	const text = body.trim();
	if (!text) return { message: "" };
	try {
		const parsed: unknown = JSON.parse(text);
		if (isRecord(parsed) && isRecord(parsed.error)) {
			const code = textValue(parsed.error.code);
			const message = textValue(parsed.error.message);
			return {
				...(code ? { code } : {}),
				message: message ?? text,
			};
		}
		if (isRecord(parsed) && typeof parsed.message === "string") {
			return { message: parsed.message };
		}
	} catch {
		// plain-text error body
	}
	return { message: text };
}

/** Recovery hint for a Lemonade image-endpoint failure (never a generic one). */
function imageErrorHint(
	modelId: string,
	status: number | undefined,
	code: string | undefined,
): string {
	const normalized = (code ?? "").toLowerCase();
	if (status === 400) {
		return normalized.includes("model_load_refused")
			? `Lemonade refused to load "${modelId}" — check pinned slots and server memory, then retry`
			: "check the prompt, size and generation parameters";
	}
	if (status === 404) {
		return normalized.includes("model_not_found")
			? `download "${modelId}" in Lemonade or choose another image model`
			: `check that "${modelId}" supports the requested image endpoint`;
	}
	if (status === 409) {
		return normalized.includes("pinned")
			? `unpin "${modelId}" or free a pinned model slot, then retry`
			: "free a model slot and retry";
	}
	if (status === 500) {
		return normalized.includes("load")
			? `"${modelId}" failed to load — check the Lemonade server log`
			: "the Lemonade backend failed — check the server log";
	}
	if (status === 501) {
		return `the "${modelId}" backend does not support this operation`;
	}
	if (status === 502) {
		return "the Lemonade backend returned no output — retry or reload the model";
	}
	return "check the Lemonade server state and retry";
}

function imageErrorMessage(
	model: LemonadeImageModel,
	status: number | undefined,
	body: string | undefined,
	fallback?: string,
): string {
	const details = errorBodyDetails(body ?? "");
	const code = details.code;
	const message = details.message || (fallback ?? "no response body");
	const statusText = status !== undefined ? ` HTTP ${status}` : "";
	const codeText = code ? ` (${code})` : "";
	return (
		`Lemonade image request for "${model.id}" failed:${statusText}${codeText}: ${message}. ` +
		imageErrorHint(model.id, status, code)
	);
}

/** Compose a caller signal with a request timeout signal (caller reason wins). */
function requestSignal(
	options: ImagesOptions | undefined,
): { signal: AbortSignal | undefined; timeoutMs: number | undefined } {
	const timeoutMs = options?.timeoutMs;
	const timeoutSignal =
		timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined;
	if (options?.signal && timeoutSignal) {
		return { signal: AbortSignal.any([options.signal, timeoutSignal]), timeoutMs };
	}
	return { signal: options?.signal ?? timeoutSignal, timeoutMs };
}

/** Merge model/request headers; caller values win; `null` suppresses a header. */
function mergeHeaders(
	model: LemonadeImageModel,
	options: ImagesOptions | undefined,
): Record<string, string> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${options?.apiKey ?? ""}`,
	};
	for (const [key, value] of Object.entries(model.headers ?? {})) {
		if (typeof value === "string") headers[key] = value;
	}
	for (const [key, value] of Object.entries(options?.headers ?? {})) {
		if (value === null) {
			delete headers[key];
			for (const existing of Object.keys(headers)) {
				if (existing.toLowerCase() === key.toLowerCase()) delete headers[existing];
			}
		} else if (typeof value === "string") {
			headers[key] = value;
		}
	}
	return headers;
}

function imageUrl(model: LemonadeImageModel, path: string): string {
	return `${model.baseUrl.replace(/\/+$/u, "")}/${path}`;
}

/** POST a request with bearer auth, hooks, timeout and abort composition. */
async function postImageRequest(
	url: string,
	init: { body: FormData | string; headers: Record<string, string> },
	model: LemonadeImageModel,
	options: ImagesOptions | undefined,
): Promise<Response> {
	if (!options?.apiKey) {
		throw new Error(`No API key for provider: ${model.provider}`);
	}
	const requestFetch = options.fetch ?? globalThis.fetch;
	const { signal, timeoutMs } = requestSignal(options);
	try {
		const response = await requestFetch(url, {
			method: "POST",
			headers: init.headers,
			body: init.body,
			signal,
		});
		await options.onResponse?.(
			{
				status: response.status,
				headers: Object.fromEntries(response.headers.entries()),
			},
			model,
		);
		return response;
	} catch (error) {
		if (signal?.aborted && !options.signal?.aborted) {
			throw new Error(`Lemonade image request timed out after ${timeoutMs}ms`);
		}
		throw error;
	}
}

// ── request metadata ─────────────────────────────────────────────────────────

/** `WIDTHxHEIGHT`, aligned to 8 pixels (Lemonade's supported size syntax). */
function parsePixelSize(value: string | undefined): { width: number; height: number } | undefined {
	if (!value) return undefined;
	const match = /^(\d+)x(\d+)$/i.exec(value.trim());
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	return width > 0 && height > 0 ? { width, height } : undefined;
}

function align8(value: number): number {
	return Math.max(8, Math.round(value / 8) * 8);
}

function tierPixels(value: string | undefined): number | undefined {
	if (!value) return undefined;
	switch (value.trim().toUpperCase()) {
		case "1K":
			return 1024;
		case "2K":
			return 2048;
		case "4K":
			return 4096;
		default:
			return undefined;
	}
}

function parseAspectRatio(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const match = /^(\d+(?:\.\d+)?)[:/](\d+(?:\.\d+)?)$/.exec(value.trim());
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	if (!Number.isFinite(width) || !Number.isFinite(height)) return undefined;
	if (width <= 0 || height <= 0) return undefined;
	return width / height;
}

/**
 * Resolve pi's `size`/`aspectRatio` and metadata dimensions to Lemonade's
 * `WIDTHxHEIGHT`. Returns `undefined` when nothing was requested, letting the
 * server use the model's recipe default (or the first reference size for
 * edits). Explicit `WIDTHxHEIGHT` (options.size or metadata.size) wins; then
 * metadata.width+height; then a `1K`/`2K`/`4K` tier (square) with an optional
 * aspect ratio applied area-preserving; then aspectRatio alone on a 1024 base.
 */
export function resolveLemonadeImageSize(
	options: ImagesOptions | undefined,
): string | undefined {
	const metadata = options?.metadata ?? {};
	const direct =
		parsePixelSize(textValue(options?.size)) ??
		parsePixelSize(textValue(metadata.size));
	if (direct) {
		return `${align8(direct.width)}x${align8(direct.height)}`;
	}
	const width = positiveInteger(metadata.width);
	const height = positiveInteger(metadata.height);
	if (width !== undefined && height !== undefined) {
		return `${align8(width)}x${align8(height)}`;
	}
	const tier = tierPixels(textValue(options?.size));
	const aspect = parseAspectRatio(textValue(options?.aspectRatio));
	if (tier === undefined && aspect === undefined) return undefined;
	const base = tier ?? 1024;
	if (aspect === undefined) return `${base}x${base}`;
	const short = Math.sqrt(aspect);
	return `${align8(base * short)}x${align8(base / short)}`;
}

/** Positive integer `n`; default 1. Values are passed through — the server
 *  enforces the edits 1–10 cap and backend-specific generation limits. */
function imageCount(metadata: Record<string, unknown>): number {
	return positiveInteger(metadata.n) ?? 1;
}

/** Optional generation parameters, passed through only when finite. */
function generationParameters(
	metadata: Record<string, unknown>,
): Record<string, number> {
	const out: Record<string, number> = {};
	const steps = finiteNumber(metadata.steps);
	if (steps !== undefined) out.steps = steps;
	const cfg = finiteNumber(metadata.cfg_scale ?? metadata.cfg);
	if (cfg !== undefined) out.cfg_scale = cfg;
	const seed = finiteNumber(metadata.seed);
	if (seed !== undefined) out.seed = seed;
	return out;
}

/** Decode a base64 PNG or data-URI mask into an in-memory blob. */
function maskBlob(value: unknown): Blob | undefined {
	const text = textValue(value);
	if (!text) return undefined;
	const dataUri = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/i.exec(text);
	const mimeType = dataUri ? `image/${dataUri[1].toLowerCase()}` : "image/png";
	const data = dataUri ? dataUri[2] : text;
	const bytes = Buffer.from(data, "base64");
	if (bytes.length === 0) {
		throw new Error("metadata.mask is not a valid base64 image");
	}
	return new Blob([bytes], { type: mimeType });
}

function imageExtension(mimeType: string): string {
	const subtype = mimeType.toLowerCase().startsWith("image/")
		? mimeType.toLowerCase().slice("image/".length)
		: "png";
	if (subtype === "jpeg") return "jpg";
	return subtype.replace(/[^a-z0-9.+-]/gu, "") || "png";
}

function inputImageBlob(image: ImageContent): { blob: Blob; filename: string } {
	const mimeType = image.mimeType || "image/png";
	return {
		blob: new Blob([Buffer.from(image.data, "base64")], { type: mimeType }),
		filename: `image.${imageExtension(mimeType)}`,
	};
}

function outputMimeType(value: unknown): string {
	const format = textValue(value)?.toLowerCase();
	switch (format) {
		case "png":
		case "image/png":
			return "image/png";
		case "jpg":
		case "jpeg":
		case "image/jpeg":
			return "image/jpeg";
		case "webp":
		case "image/webp":
			return "image/webp";
		case "gif":
		case "image/gif":
			return "image/gif";
		default:
			return "image/png";
	}
}

async function readImageBody(response: Response): Promise<{ text: string; body?: unknown }> {
	const text = await response.text();
	if (!response.ok) return { text };
	try {
		const body: unknown = JSON.parse(text);
		return { text, body };
	} catch {
		throw new Error(
			`Lemonade returned an invalid JSON response (HTTP ${response.status})`,
		);
	}
}

interface ParsedGeneratedImages {
	images: ImageContent[];
	responseId?: string;
}

function parseGeneratedImages(
	body: unknown,
	model: LemonadeImageModel,
): ParsedGeneratedImages {
	if (!isRecord(body)) {
		throw new Error(`Lemonade image endpoint for "${model.id}" returned an unexpected response`);
	}
	const mimeType = outputMimeType(body.output_format);
	const data = body.data;
	if (!Array.isArray(data) || data.length === 0) {
		throw new Error(`Lemonade image endpoint for "${model.id}" returned no images`);
	}
	const images: ImageContent[] = [];
	for (const entry of data) {
		if (!isRecord(entry) || typeof entry.b64_json !== "string" || entry.b64_json.length === 0) {
			throw new Error(
				`Lemonade image endpoint for "${model.id}" returned an invalid data entry`,
			);
		}
		images.push({ type: "image", data: entry.b64_json, mimeType });
	}
	const created = finiteNumber(body.created);
	return {
		images,
		...(created !== undefined ? { responseId: String(created) } : {}),
	};
}

function successResult(
	model: LemonadeImageModel,
	output: AssistantImages["output"],
	responseId?: string,
	usage?: Usage,
): AssistantImages {
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output,
		...(responseId ? { responseId } : {}),
		...(usage ? { usage } : {}),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

// ── API image adapter (generations / edits) ──────────────────────────────────

function generationBody(
	model: LemonadeImageModel,
	prompt: string,
	metadata: Record<string, unknown>,
	size: string | undefined,
): Record<string, unknown> {
	return {
		model: model.id,
		prompt,
		n: imageCount(metadata),
		...(size ? { size } : {}),
		...generationParameters(metadata),
		response_format: "b64_json",
	};
}

function editsForm(
	model: LemonadeImageModel,
	prompt: string,
	images: readonly ImageContent[],
	metadata: Record<string, unknown>,
	size: string | undefined,
): FormData {
	const form = new FormData();
	form.append("model", model.id);
	form.append("prompt", prompt);
	form.append("n", String(imageCount(metadata)));
	if (size) form.append("size", size);
	const parameters = generationParameters(metadata);
	if (parameters.steps !== undefined) form.append("steps", String(parameters.steps));
	if (parameters.cfg_scale !== undefined) {
		form.append("cfg_scale", String(parameters.cfg_scale));
	}
	if (parameters.seed !== undefined) form.append("seed", String(parameters.seed));
	form.append("response_format", "b64_json");
	for (const image of images) {
		const { blob, filename } = inputImageBlob(image);
		form.append("image[]", blob, filename);
	}
	const mask = maskBlob(metadata.mask);
	if (mask) form.append("mask", mask, "mask.png");
	return form;
}

async function requestGeneration(
	model: LemonadeImageModel,
	prompt: string,
	metadata: Record<string, unknown>,
	options: ImagesOptions | undefined,
): Promise<AssistantImages> {
	const size = resolveLemonadeImageSize(options);
	const body: Record<string, unknown> = generationBody(model, prompt, metadata, size);
	const transformed = await options?.onPayload?.(body, model);
	const payload = isRecord(transformed) ? transformed : body;
	const response = await postImageRequest(
		imageUrl(model, "images/generations"),
		{
			body: JSON.stringify(payload),
			headers: mergeHeaders(model, options),
		},
		model,
		options,
	);
	if (!response.ok) {
		const text = await response.text();
		throw new Error(imageErrorMessage(model, response.status, text));
	}
	const { body: parsed } = await readImageBody(response);
	const { images, responseId } = parseGeneratedImages(parsed, model);
	return successResult(model, images, responseId);
}

async function requestEdit(
	model: LemonadeImageModel,
	prompt: string,
	images: readonly ImageContent[],
	metadata: Record<string, unknown>,
	options: ImagesOptions | undefined,
): Promise<AssistantImages> {
	const size = resolveLemonadeImageSize(options);
	const form = editsForm(model, prompt, images, metadata, size);
	await options?.onPayload?.(form, model);
	const response = await postImageRequest(
		imageUrl(model, "images/edits"),
		{ body: form, headers: mergeHeaders(model, options) },
		model,
		options,
	);
	if (!response.ok) {
		const text = await response.text();
		throw new Error(imageErrorMessage(model, response.status, text));
	}
	const { body: parsed } = await readImageBody(response);
	const { images: output, responseId } = parseGeneratedImages(parsed, model);
	return successResult(model, output, responseId);
}

async function generateViaApi(
	model: LemonadeImageModel,
	context: ImagesContext,
	options: ImagesOptions | undefined,
): Promise<AssistantImages> {
	const input = context.input ?? [];
	const prompt = input
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n\n");
	const images = input.filter((block): block is ImageContent => block.type === "image");
	const metadata = options?.metadata ?? {};
	if (!isRecord(metadata)) {
		throw new Error("options.metadata must be an object");
	}
	if (images.length === 0) {
		if (metadata.mask !== undefined) {
			throw new Error(
				`${model.id} received metadata.mask without an input image — masks are edits-only`,
			);
		}
		return requestGeneration(model, prompt, metadata, options);
	}
	return requestEdit(model, prompt, images, metadata, options);
}

// ── chat Omni adapter ────────────────────────────────────────────────────────

function dataUriImage(uri: string): ImageContent | undefined {
	const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(uri.trim());
	if (!match) return undefined;
	return { type: "image", data: match[2], mimeType: match[1].toLowerCase() };
}

interface ExtractedChatImages {
	images: ImageContent[];
	text: string;
}

/** Extract every markdown/HTML data-URI image and strip media elements. */
function extractChatImages(content: string): ExtractedChatImages {
	const images: ImageContent[] = [];
	let text = content;
	const markdown = /!\[[^\]]*\]\((data:image\/[^)]+)\)/g;
	text = text.replace(markdown, (_match, uri: string) => {
		const image = dataUriImage(uri);
		if (image) images.push(image);
		return "";
	});
	const html = /<img\b[^>]*\bsrc\s*=\s*["'](data:image\/[^"']+)["'][^>]*>/gi;
	text = text.replace(html, (_match, uri: string) => {
		const image = dataUriImage(uri);
		if (image) images.push(image);
		return "";
	});
	// Omni collections can return TTS audio as `<audio>data:...</audio>`;
	// `generateImages` has no audio block, so strip the player markup.
	text = text
		.replace(/<audio\b[^>]*>[\s\S]*?<\/audio>/gi, "")
		.replace(/<audio\b[^>]*\/>/gi, "")
		.trim();
	return { images, text };
}

function chatUsage(
	model: LemonadeImageModel,
	value: unknown,
): Usage | undefined {
	if (!isRecord(value)) return undefined;
	const input = finiteNumber(value.prompt_tokens ?? value.input_tokens) ?? 0;
	const output = finiteNumber(value.completion_tokens ?? value.output_tokens) ?? 0;
	if (input === 0 && output === 0) return undefined;
	const usage: Usage = {
		input: Math.max(0, input),
		output: Math.max(0, output),
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: Math.max(0, input) + Math.max(0, output),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

function chatContentParts(input: ImagesContext["input"]): Array<Record<string, unknown>> {
	const text = input
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n\n");
	const parts: Array<Record<string, unknown>> = [];
	if (text) parts.push({ type: "text", text });
	for (const block of input) {
		if (block.type !== "image") continue;
		parts.push({
			type: "image_url",
			image_url: { url: `data:${block.mimeType};base64,${block.data}` },
		});
	}
	return parts;
}

interface ChatCompletionResponse {
	id?: unknown;
	choices?: unknown;
	usage?: unknown;
}

function extractChatContent(body: unknown, model: LemonadeImageModel): string {
	if (!isRecord(body)) {
		throw new Error(`Lemonade chat endpoint for "${model.id}" returned an unexpected response`);
	}
	const choices = body.choices;
	if (!Array.isArray(choices) || choices.length === 0 || !isRecord(choices[0])) {
		throw new Error(`Lemonade chat endpoint for "${model.id}" returned no choices`);
	}
	const message = (choices[0] as { message?: unknown }).message;
	if (!isRecord(message)) {
		throw new Error(`Lemonade chat endpoint for "${model.id}" returned no message`);
	}
	const content = message.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
			.map((part) => (part as { text: string }).text)
			.join("");
	}
	throw new Error(`Lemonade chat endpoint for "${model.id}" returned message content in an unsupported shape`);
}

async function generateViaChat(
	model: LemonadeImageModel,
	context: ImagesContext,
	options: ImagesOptions | undefined,
): Promise<AssistantImages> {
	const input = context.input ?? [];
	const parts = chatContentParts(input);
	if (parts.length === 0) {
		throw new Error(`${model.id} needs text or image input`);
	}
	const metadata = options?.metadata ?? {};
	if (!isRecord(metadata)) {
		throw new Error("options.metadata must be an object");
	}
	const body: Record<string, unknown> = {
		model: model.id,
		messages: [{ role: "user", content: parts }],
		stream: false,
	};
	const maxTokens = positiveInteger(metadata.max_tokens);
	if (maxTokens !== undefined) body.max_tokens = maxTokens;
	const temperature = finiteNumber(metadata.temperature);
	if (temperature !== undefined) body.temperature = temperature;
	const transformed = await options?.onPayload?.(body, model);
	const payload = isRecord(transformed) ? transformed : body;
	const response = await postImageRequest(
		imageUrl(model, "chat/completions"),
		{
			body: JSON.stringify(payload),
			headers: mergeHeaders(model, options),
		},
		model,
		options,
	);
	if (!response.ok) {
		const text = await response.text();
		throw new Error(imageErrorMessage(model, response.status, text));
	}
	const { body: parsed } = await readImageBody(response);
	const content = extractChatContent(parsed, model);
	const { images, text } = extractChatImages(content);
	if (images.length === 0 && !text) {
		throw new Error(`Lemonade chat model "${model.id}" returned no text or images`);
	}
	const output: AssistantImages["output"] = [];
	if (text) output.push({ type: "text", text });
	output.push(...images);
	const responseId = textValue((parsed as ChatCompletionResponse).id);
	const usage = chatUsage(model, (parsed as ChatCompletionResponse).usage);
	return successResult(model, output, responseId, usage);
}

// ── provider entry point ─────────────────────────────────────────────────────

/** Provider `generateImages` implementation: dispatches by `model.api` and
 *  never rejects (errors become an error `AssistantImages` result). */
export async function generateLemonadeImages(
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: ImagesOptions,
): Promise<AssistantImages> {
	const base: Pick<AssistantImages, "api" | "provider" | "model"> = {
		api: model.api,
		provider: model.provider,
		model: model.id,
	};
	const lemonade = isLemonadeImageModel(model) ? model : undefined;
	try {
		if (!lemonade) {
			throw new Error(`Unsupported Lemonade image model API: ${model.api}`);
		}
		if (lemonade.api === CHAT_IMAGE_API) {
			return await generateViaChat(lemonade, context, options);
		}
		return await generateViaApi(lemonade, context, options);
	} catch (error) {
		return {
			...base,
			output: [],
			stopReason: options?.signal?.aborted ? "aborted" : "error",
			errorMessage:
				error instanceof Error && error.message.startsWith("Lemonade image request")
					? formatError(error)
					: `${formatError(error)}. ${imageErrorHint(model.id, undefined, undefined)}`,
			timestamp: Date.now(),
		};
	}
}
