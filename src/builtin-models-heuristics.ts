/**
 * Id-based compat heuristics for Lemonade's **builtin** models.
 *
 * Derived from the builtin-model ground-truth analysis (fetched chat
 * templates and Loom cards for every builtin model). Lemonade does not expose the chat template through its
 * API (`/api/show` hard-codes `template: ""`; lemonade-sdk/lemonade#3644
 * requests template exposure), so the model id is the best available signal
 * for which wire mechanism the model's template consumes.
 *
 * This module is deliberately separate from the core discovery/mapping logic
 * in `index.ts`: the rules are best-effort, cover only the builtin models
 * catalog, and can misfire on a user model that shares an id pattern but
 * uses a different template. `models.json` `compat` overrides always win.
 * The rules take the model's `recipe` as an optional second argument: Loom
 * bundles (`loom-fun/*`) carry their request contract in `llm_config.json`
 * rather than a jinja template, and their always-on cards need
 * recipe-aware level maps.
 *
 * Vision is intentionally **not** heurised here: the `vision` capability
 * from `/api/show` is the only trustworthy signal (a user model with a
 * builtin-like id may have no `mmproj` companion).
 *
 * Image models are heurised here too (the general heuristics module — no
 * separate image file): live `/v1/models` labels are the discovery oracle,
 * but builtin-family rules correct stale/incomplete labels (e.g. an edit
 * capability the live label omits). Upscaling/video/3D entries are classified
 * for coverage but are not registered as native image models.
 */
import type {
	ChatTemplateKwargValue,
	OpenAICompletionsCompat,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";

/** Compat hints for one builtin model id (or `undefined` — see below). */
export interface BuiltinModelsCompatHints {
	/**
	 * `compat.thinkingFormat` for the id's family. `undefined` means the
	 * default `openai` format applies — correct for gpt-oss (its templates
	 * read `reasoning_effort`, which llama.cpp handles natively) and inert
	 * for the always-on families (Bonsai, Jan, Muse-Glimmer 1.0,
	 * Phi-4-mini-reasoning), whose templates emit static `\n` tags
	 * or take a system-prompt directive no pi format covers.
	 */
	thinkingFormat?: OpenAICompletionsCompat["thinkingFormat"];
	/**
	 * `compat.chatTemplateKwargs` for families whose templates read a
	 * non-standard kwarg: LFM2.5 (boolean `thinking`), Muse-Glimmer 1.0
	 * (`reasoning_strength`), and DeepSeek-V4.1 (`enable_thinking`).
	 * Muse-Glimmer 1.5 and Mistral 5 Nano instead use native
	 * `reasoning_effort`, so they need no kwargs.
	 */
	chatTemplateKwargs?: Record<string, ChatTemplateKwargValue>;
}

/**
 * Builtin-model compat hints for a model id.
 *
 * Every rule is verified against the fetched template/card contract of at
 * least one member of its family (2026-12-05 sync: lemonade v2026.50.5;
 * previously 2026-11-28 at 8b48e29f, which covered the full Loom verdicts):
 *
 * - `qwen` — Qwen4, Qwen3.8 (+ Flash-Next), Swift-1.5, K2-Horizon,
 *   Spark-X2.6 and Inkling-Loom: their templates/cards read the
 *   `enable_thinking` kwarg **and** a strict `reasoning_effort` enum
 *   (`xhigh`/`medium`/`low`, `high`→`xhigh`). Thinking defaults ON, so the
 *   `qwen` format is safe here despite the server stripping a top-level
 *   `enable_thinking: true` (the template falls back to ON); OFF is handled
 *   by the server's disable path, and the mapped `reasoning_effort` reaches
 *   llama.cpp natively (the same wire path gpt-oss uses). Swift-1.5 (the
 *   Strata backend's GSQ-RCO re-quantization of Qwen3.8-Flash-Next) carries
 *   the identical template (strict `xhigh`/`medium`/`low` enum, no `high`
 *   alias) and the Strata engine maps pi's effort words onto it. Inkling-Loom
 *   has no jinja template: its card is a toggle + graded-effort card, and the
 *   server's disable path supplies the `enable_thinking: false` kwarg Loom
 *   reads. Qwen4's model card documents `reasoning_effort`
 *   `xhigh`/`high`/`low`/`off` and `enable_thinking: false` ≡ off; its
 *   Loom card is a toggle + `low`/`high`/`xhigh` card.
 * - `openai` — Mistral 5 Nano reads native `reasoning_effort` as a strict
 *   `low`/`high`/`max` enum (default `high`); Muse-Glimmer 1.5 reads
 *   `low`/`medium`/`high`/`xhigh` (default `xhigh`). llama.cpp accepts
 *   `none` as a hard disable independently of those template enums. The
 *   Mistral's Gufo and Loom cards cannot disable thinking (off renders low
 *   and may still think), so their maps hide off instead.
 * - `deepseek` — DeepSeek-R1-Distill: static `\n` always-on; the
 *   payload is inert but consistent.
 * - `qwen-chat-template` — templates that read the `enable_thinking`
 *   jinja kwarg / Loom card toggle: Qwen3/3.5/3.6 (all recipes), MiniCPM
 *   4.1/5/V-4.5+/V-4.7/o-4.5, GLM-4.5/4.7, Nemotron-3, Ornith-1 (1.0+
 *   1.5), DeepSeek-V4 (defaults to thinking OFF), PromptBridge, SmolLM3,
 *   Cogito-v2, Gemma-4 (`gemma-4`/`gemma4` — the canonical template reads
 *   the kwarg in both directions and injects `<|think|>` itself when
 *   enabled), LFM3, Laguna-XS-2.1, Mellum2.1, Nanbeige4.3, Sage-A1.5 and
 *   Spark-X2.5 (Loom cards). Gemma-3 is excluded (its `/think` prompt
 *   tokens have no kwarg equivalent). Works for both ON
 *   and OFF on llama.cpp and vLLM: Lemonade's server-side thinking
 *   normalization strips a top-level `enable_thinking: true`, so the
 *   `qwen` format cannot turn thinking on.
 * - `chat-template` + kwargs — LFM2.5 reads a boolean `thinking` kwarg;
 *   (Loom 24B-A2B is always-on and recipe-overridden to `openai`);
 *   Muse-Glimmer 1.0 reads a free-form `reasoning_strength` string (rendered
 *   into the system prompt as `Reasoning strength: <value>.`), and
 *   DeepSeek-V4.1 reads `enable_thinking` as an alias for its
 *   `thinking_mode` ("chat"/"thinking") — resolved from the selected
 *   thinking level via `$var: "thinking.enabled"` / `$var:
 *   "thinking.effort"`. The V4.1 kwarg form matters because its template
 *   strictly validates `reasoning_effort` ("low"/"medium"/"high"/"max" or
 *   an int 1–100): the server's disable path rewrites `reasoning_effort`
 *   to `"none"` on every disable-intent request, which would raise a
 *   template exception under `qwen`/`qwen-chat-template`/`openai` — the
 *   kwarg path never sends `reasoning_effort`, so OFF renders
 *   `thinking_mode: "chat"` and the effort stays at its default. Muse
 *   uses `$var: "thinking.effort"` and omits the kwarg when thinking is
 *   off (the model is always-on — the strength is the only control it
 *   has).
 */
export function builtinModelsCompatHints(
	id: string,
	recipe?: string,
): BuiltinModelsCompatHints | undefined {
	const n = id.toLowerCase();
	// SGLang's Qwen4 guide documents chat_template_kwargs.reasoning_effort;
	// SGLang serving_chat.py @ ee2f7f12 confirms explicit kwargs win
	// and validates that enable_thinking agrees with the effort. Keep effort
	// in the kwargs and omit it on disable; Lemonade then applies
	// enable_thinking=false + separate_reasoning=false.
	if (recipe?.toLowerCase() === "sglang" && /qwen4/.test(n)) {
		return {
			thinkingFormat: "chat-template",
			chatTemplateKwargs: {
				enable_thinking: { $var: "thinking.enabled" },
				reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
			},
		};
	}
	// Loom bundles carry their own template contract (`llm_config.json`):
	// toggle cards read `chat_template_kwargs.enable_thinking`; effort cards
	// read `reasoning_effort` (the bundled config carries per-level
	// instructions). Always-on cards ignore both. These two families are
	// always-on on Loom, where the generic family rule would send a
	// template kwarg the card does not read.
	if (recipe?.toLowerCase() === "loom") {
		if (/muse-glimmer|^lfm2\.5-24b/.test(n)) return { thinkingFormat: "openai" };
		// Inkling's card is a toggle + graded-effort card: the server's
		// disable path turns the top-level `enable_thinking: false` into
		// `chat_template_kwargs.enable_thinking: false`, which Loom reads.
		if (/inkling/.test(n)) return { thinkingFormat: "qwen" };
	}
	if (/deepseek-r1/.test(n)) return { thinkingFormat: "deepseek" };
	if (/qwen4|qwen3\.8/.test(n)) return { thinkingFormat: "qwen" };
	// Swift-1.5 is the GSQ-RCO re-quantization of Qwen3.8-Flash-Next: the
	// same template (enable_thinking kwarg + strict xhigh/medium/low enum),
	// but the id carries no "qwen" — an explicit rule is required.
	if (/^swift-1\.5/.test(n)) return { thinkingFormat: "qwen" };
	if (/k2-horizon/.test(n)) return { thinkingFormat: "qwen" };
	if (/spark-x2\.6/.test(n)) return { thinkingFormat: "qwen" };
	if (/deepseek-v4\.1/.test(n)) {
		return {
			thinkingFormat: "chat-template",
			chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
		};
	}
	if (
		/qwen|minicpm|nemotron|promptbridge|smollm3|ornith|deepseek-v4|gemma-?4|cogito|lfm3|laguna|mellum|nanbeige|sage|spark-x2\.5/.test(
			n,
		) ||
		/glm-4\.[57]/.test(n)
	) {
		return { thinkingFormat: "qwen-chat-template" };
	}
	if (/^lfm2\.5(-| )/.test(n)) {
		return {
			thinkingFormat: "chat-template",
			chatTemplateKwargs: { thinking: { $var: "thinking.enabled" } },
		};
	}
	// Muse 1.5 replaced the 1.0 `reasoning_strength` kwarg with the native
	// `reasoning_effort` enum. Keep this ahead of the generic 1.0 rule.
	if (/^muse-glimmer-1\.5/.test(n)) return { thinkingFormat: "openai" };
	if (/muse-glimmer/.test(n)) {
		return {
			thinkingFormat: "chat-template",
			chatTemplateKwargs: {
				reasoning_strength: { $var: "thinking.effort", omitWhenOff: true },
			},
		};
	}
	return undefined;
}

/**
 * Per-model `thinkingLevelMap` for builtin models whose templates accept
 * graded thinking effort.
 * Returns `undefined` for every other id — the caller keeps the
 * restricted `{ off, medium }` default.
 *
 * - Qwen3.8 — strict enum `xhigh`/`medium`/`low` (`high` is an alias for
 *   `xhigh`, anything else raises a template exception): the accepted
 *   range is exposed as-is — `low`/`medium`/`xhigh`; `minimal` is hidden
 *   (it would be a duplicate of `low`) and `high` is hidden (a duplicate
 *   of `xhigh`). Swift-1.5 shares this template (fetched
 *   `ukisai/Swift-1.5-Qwen3.8-Flash-Next-GSQ-RCO-GGUF` GGUF KV): the same
 *   enum with no `high` alias, so it gets the same map.
 * - Qwen4 — documented `reasoning_effort` enum `xhigh`/`high`/`low`/`off`
 *   (default `high`): expose `off`/`low`/`high`/`xhigh`; hide `minimal`
 *   and `medium` (unsupported). The Loom card reads the same graded levels
 *   through `chat_template_kwargs.enable_thinking` (off) and
 *   `reasoning_effort` (on).
 * - Mistral 5 Nano — strict native `low`/`high`/`max` enum (default `high`):
 *   expose those levels and hide `minimal`/`medium`/`xhigh`. llama.cpp uses
 *   its `none` hard disable; Gufo and Loom hide off because disabled renders
 *   low and the model may still think.
 * - Muse-Glimmer 1.5 — strict native `low`/`medium`/`high`/`xhigh` enum
 *   (default `xhigh`), with `none` as llama.cpp's hard disable; hide
 *   `minimal` and `max`. Muse 1.0 keeps its older free-form map below.
 * - gpt-oss — `reasoning_effort` is a free-form string the template
 *   renders verbatim (trained on the OpenAI-style levels): the full
 *   `none`/`minimal`/`low`/`medium`/`high` range, `xhigh` hidden.
 * - Muse-Glimmer — `reasoning_strength` is a free-form string (default
 *   `high`): the same range as gpt-oss, delivered through
 *   `chatTemplateKwargs` (see `builtinModelsCompatHints`); the Loom card is
 *   always-on and recipe-overridden to a medium-only map.
 * - Inkling — full `off`…`max` map (strict `reasoning_effort` enum; the
 *   GGUF template and the Loom card both accept every pi level).
 * - Spark-X2.6 — `off: "none"`, only `low`/`high` exposed, `medium` hidden.
 * - Loom always-on cards / LFM2.5-24B-A2B / Muse-Glimmer-Loom — medium-only
 *   map. gpt-oss-Loom — `off: null`, `low`/`medium`/`high` exposed.
 * - K2-Horizon — strict enum `high`/`medium`/`low` (anything else raises a
 *   template exception; the disable branch precedes the effort chain, so
 *   the server's disable-path `reasoning_effort: "none"` rewrite is safe):
 *   `low`/`medium`/`high` exposed, `minimal`/`xhigh` hidden.
 * - GLM-5.3 — enum `low`/`high`, anything else (including the server's
 *   disable-path `"none"`) falls back to `max`: thinking cannot be turned
 *   off, so `off` is hidden (clampThinkingLevel maps an off request to
 *   `low` instead of lying); `minimal`/`medium`/`xhigh` hidden.
 * - Jan — always-on with no off-switch (all three disable paths verified
 *   inert), but it genuinely reasons: a medium-only map, so the selector
 *   shows a read-only "thinking: medium" instead of a dead "off".
 */
export function builtinModelsThinkingLevelMap(
	id: string,
	recipe?: string,
): ThinkingLevelMap | undefined {
	const n = id.toLowerCase();
	const mediumOnly = {
		off: null,
		minimal: null,
		low: null,
		medium: "medium",
		high: null,
		xhigh: null,
	};
	if (/^mistral-5-nano-/.test(n)) {
		return {
			off:
				recipe?.toLowerCase() === "gufo" || recipe?.toLowerCase() === "loom"
					? null
					: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		};
	}
	// Swift-1.5 shares the Qwen3.8-Flash-Next template (strict
	// xhigh/medium/low enum) — the Qwen3.8 map below applies unchanged.
	const isQwen38Like = /qwen3\.8/.test(n) || /^swift-1\.5/.test(n);
	// Loom cards whose own `llm_config.json` says `thinking: "always"`:
	// there is no off-switch (their READMEs list reasoning effort as
	// "not applicable"). A medium-only map makes the selector a read-only
	// indicator instead of a dead "off".
	if (recipe?.toLowerCase() === "loom") {
		if (/flint|muse-glimmer|^lfm2\.5-24b/.test(n)) return mediumOnly;
		if (/gpt-oss/.test(n)) {
			return {
				off: null,
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: null,
			};
		}
	}
	if (/^muse-glimmer-1\.5/.test(n)) {
		return {
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: null,
		};
	}
	if (/inkling/.test(n)) {
		return {
			off: "none",
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		};
	}
	if (/spark-x2\.6/.test(n)) {
		return {
			off: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: null,
		};
	}
	if (/qwen4/.test(n)) {
		return {
			off: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: "xhigh",
		};
	}
	if (isQwen38Like) {
		return {
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: null,
			xhigh: "xhigh",
		};
	}
	if (/k2-horizon/.test(n)) {
		return {
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
		};
	}
	if (/glm-5\.3/.test(n)) {
		return {
			off: null,
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
		};
	}
	if (/gpt-oss/.test(n) || /muse-glimmer/.test(n)) {
		return {
			off: "none",
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
		};
	}
	if (/^jan-(v1|nano)/.test(n)) {
		// Jan is always-on (no off-switch — verified inert for
		// reasoning_effort:"none", enable_thinking:false, and /no_think)
		// but it genuinely reasons (the server streams reasoning_content).
		// Expose only "medium" as a read-only indicator; an "off" option
		// would be a lie (it cannot be disabled).
		//
		// The Jan family is NOT internally consistent: only the v1 and nano
		// lineages prime `think`. Jan-v3.5-4B and Jan-code-4b use a plain
		// chat+tools template with no thinking structure at all, so they are
		// deliberately excluded (a false positive would show a selector on a
		// model that never thinks).
		return {
			off: null,
			minimal: null,
			low: null,
			medium: "medium",
			high: null,
			xhigh: null,
		};
	}
	return undefined;
}

/**
 * Whether the id belongs to a family of builtin models with a
 * **verified thinking control** (a working toggle or a truthful graded-effort
 * selector).
 *
 * Stricter than the format rules above, because it drives `reasoning`
 * detection in `toModel`: a false positive would show a thinking
 * selector that does nothing. Deliberately excluded (no toggle — the
 * selector would be dead):
 *
 * - Qwen3 Instruct-2507 / Coder / Next / VL — non-thinking only
 * - Qwen2.5 and older — no thinking
 * - MiniCPM3 / 4-8B / V-4 / o-2.6 — no kwarg in the template
 * - DeepSeek-R1-Distill — static always-on (catalog-labelled `reasoning`,
 *   so it gets the selector from the capability, not this fallback)
 * - Bonsai — static always-on template, but the served Q1_0 quantization
 *   doesn't follow the `think` priming (no thinking generated to display)
 * - Phi-4-mini-reasoning — static always-on (catalog-labelled `reasoning`)
 * - gpt-oss — the GGUF variants are catalog-labelled; the ONNX (ryzenai)
 *   variant is a pure proxy to the external AMD runtime with no
 *   thinking-handling code in the Lemonade path (external runtime
 *   unverified)
 * - Gemma-4 NPU deployments (`-npu` ids, 2026-11-20 sync) — same
 *   unverified AMD runtime, and the catalog labels no `reasoning` for
 *   them; the template defaults thinking OFF and has no `/no_think`
 *   priming, so a selector without verified `chat_template_kwargs`
 *   support would be dead. The GGUF/MTP/ROCmFP4 variants stay included
 * - HyperCLOVAX / Gemma-3 / Qwen2.5 / Llama-3.2 / Qwen3 Instruct-2507 /
 *   Coder / VL Loom cards — no thinking structure (2026-11-28 sync)
 *
 * The 2026-12-05 sync adds Qwen4 (GGUF/Gufo/Loom), recovering the GGUF
 * variant even though the catalog omits its `reasoning` label. The
 * 2026-11-28 sync added flint, inkling, laguna, mellum, nanbeige, sage,
 * spark-x2.5/x2.6, glm-5.3 and k2-horizon; MiniCPM was extended to V-4.7.
 * The 2026-12-12 sync adds Swift-1.5 (the GSQ-RCO re-quantization of
 * Qwen3.8-Flash-Next; identical template, verified in the fetched GGUF KV
 * and the `base/` chat template).
 * Loom always-on cards (Flint, LFM2.5-24B-A2B, Muse-Glimmer) remain
 * included and get recipe-aware medium-only maps. The `recipe` argument is
 * accepted for API symmetry; the regexes are recipe-independent (Loom ids
 * carry the family name).
 *
 * Mistral 5 Nano and Muse Glimmer 1.5 are also included: their native
 * `reasoning_effort` enums provide a truthful graded selector. Off is hidden
 * for Mistral's Gufo and Loom cards (disabled renders low and may still
 * think); llama.cpp's native `none` hard disable covers the GGUF path.
 *
 * Jan is included without a graded effort enum — but only the
 * `v1` and `nano` lineages (`/^jan-(v1|nano)/`), which genuinely reason
 * (the server streams `reasoning_content`) with no off-switch (verified
 * inert for `reasoning_effort:"none"`, `enable_thinking:false`, and
 * `/no_think`). They are exposed with a medium-only `thinkingLevelMap`
 * (see `builtinModelsThinkingLevelMap`) — a read-only "thinking: medium"
 * indicator, since an "off" option would be a lie. The Jan family is NOT
 * internally consistent: Jan-v3.5-4B and Jan-code-4b use a plain
 * chat+tools template with no thinking structure, so they are excluded
 * (a false positive would show a selector on a model that never thinks).
 *
 * All included families are verified in the fetched template/card of at
 * least one member (latest: 2026-12-23 sync, Lemonade main 734ab44e). The catalog labels
 * only some of these as `reasoning` (mostly the GGUF variants of
 * families whose vLLM variants are labelled), so this recovers the rest.
 */
export function isBuiltinModelsThinkingFamily(
	id: string,
	recipe?: string,
): boolean {
	const n = id.toLowerCase();
	return (
		/qwen3-(?!coder|next|vl|.*instruct-2507)/.test(n) ||
		/qwen3\.[5-9]/.test(n) ||
		/qwen4/.test(n) ||
		/^mistral-5-nano-/.test(n) ||
		/^muse-glimmer-1\.5/.test(n) ||
		/^swift-1\.5/.test(n) ||
		/deepseek-v4/.test(n) ||
		/minicpm(4\.1|5|[-_ ]?v-4\.[5-7]|-o-4\.5)/.test(n) ||
		/glm-4\.[57]|glm-5\.3/.test(n) ||
		/nemotron-3/.test(n) ||
		/k2-horizon/.test(n) ||
		/^lfm2\.5(-| )/.test(n) ||
		/promptbridge/.test(n) ||
		/smollm3/.test(n) ||
		/ornith/.test(n) ||
		/gemma-?4(?![\w-]*-npu\b)/.test(n) ||
		/cogito/.test(n) ||
		/flint|inkling|laguna|mellum|nanbeige|sage|spark-x2\.[56]/.test(n) ||
		/^jan-(v1|nano)/.test(n)
	);
}

/**
 * Image-model capability hints for one model id.
 *
 * Every builtin image/Omni/upscale/video/3D entry has a verdict here (the
 * coverage test asserts it). The verdicts come from the builtin catalog labels
 * plus live endpoint verification where labels are stale or incomplete.
 *
 * - `chat-image` — an Omni collection (`collection.omni`); the runtime
 *   `components` array decides image/edit/vision, so it is registered as a
 *   chat-image model, not an API image model.
 * - `api-image` — served by `/v1/images/generations` and `/v1/images/edits`
 *   (the `edit` flag says whether the model is a genuine instruction editor).
 * - `upscale` — an upscaling model (`upscaling` + `on-demand`), classified
 *   for coverage but not registered natively (no `/v1/images/upscale`
 *   adapter yet).
 * - `video` / `3d` — separate modalities, classified only.
 *
 * Builtin ids win over live labels (labels can omit `edit`, or an older
 * server can carry no labels at all). Non-builtin ids fall back to the live
 * labels: `upscaling`/`on-demand` → upscale, `image` → api-image with
 * `edit` from the label, `video`-only → video, `3d` → 3d. The same
 * best-effort caveat as the chat hints: a user model sharing a builtin id
 * pattern can mismatch.
 */
export interface BuiltinImageModelHints {
	kind?: "chat-image" | "api-image" | "upscale" | "video" | "3d";
	edit?: boolean;
	source: "builtin" | "labels";
}

/**
 * Image-model capability hints for a model id.
 *
 * Edit verdicts (builtin catalog + live endpoint tests, 2026-11-29 sync):
 *
 * - `flux-2-klein-*` — genuine image editors (generation/edit/multi-reference/
 *   `n=2`/PNG-mask verified on Flux-2-Klein-9B-GGUF; the 4B/4B-TheNoise/
 *   9B-TheNoise variants also verified).
 * - `qwen-image-2.1-*` — genuine image editor (verified on
 *   Qwen-Image-2.1-Turbo-INT8).
 * - `krea-2-*`, `moss-image-*` — live endpoint verdict: `/v1/images/edits`
 *   returns HTTP 500, so generation-only in practice despite the builtin
 *   `edit` label.
 * - `h3-image-*` — genuine image editor (verified; multi-reference/`n=2`/
 *   mask/empty-prompt pass).
 * - `fibo-2-*`, `ideogram-*` — genuine image editors (Phase 0 verified
 *   true-edit on Fibo-2.0-Edit-Turbo-INT8 and Ideogram-4.6, 2026-12-12 sync).
 * - `qwen-image-2512-*` and the older `qwen-image-gguf` — generation-only in
 *   practice: `/v1/images/edits` accepts the request but returns near-copies
 *   for synthetic shapes (natural-image edits are unreliable); `input` stays
 *   text-only.
 * - `sd-turbo*`, `sdxl-*`, `sd-1.5*`, `z-image-*`, `anima-*` — generation
 *   only.
 *
 * Upscaling/video/3D entries are classified but not registered as native
 * image models (`upscale`/`video`/`3d`).
 */
export function builtinImageModelHints(
	id: string,
	recipe?: string,
	labels?: string[],
): BuiltinImageModelHints | undefined {
	const n = id.toLowerCase();
	const liveLabels = (labels ?? []).map((label) => label.toLowerCase());
	// Omni collections: recipe is the authoritative signal; the id fallback
	// covers builtin collections served by a server that omitted the recipe.
	if (recipe?.toLowerCase() === "collection.omni") {
		return { kind: "chat-image", source: "builtin" };
	}
	if (/lmx-omni|rpg-halotales/.test(n)) {
		return { kind: "chat-image", source: "builtin" };
	}
	// Upscaling families (`upscaling` + `on-demand`) — classified, not native.
	if (/real-esrgan|lsdir|nmkd|remacri/.test(n)) {
		return { kind: "upscale", source: "builtin" };
	}
	// Video/3D families — separate modalities. A model carrying both `image`
	// and `video` labels serves image (Lemonade routes on `image` when both
	// are present), so the builtin video rule yields to the image label.
	if (/^wan2|ltx-2|h3-video/.test(n) && !liveLabels.includes("image")) {
		return { kind: "video", source: "builtin" };
	}
	if (/trellis|hunyuan3d/.test(n)) {
		return { kind: "3d", source: "builtin" };
	}
	// API image models. Specific families first: the generic qwen-image rule
	// would otherwise shadow the edit-capable Qwen-Image-2.1.
	if (/flux-2-klein/.test(n)) {
		return { kind: "api-image", edit: true, source: "builtin" };
	}
	if (/qwen-image-2\.1/.test(n)) {
		return { kind: "api-image", edit: true, source: "builtin" };
	}
	if (/h3-image/.test(n)) {
		return { kind: "api-image", edit: true, source: "builtin" };
	}
	if (/fibo-2/.test(n)) {
		return { kind: "api-image", edit: true, source: "builtin" };
	}
	if (/ideogram/.test(n)) {
		return { kind: "api-image", edit: true, source: "builtin" };
	}
	if (/krea-2|moss-image/.test(n)) {
		return { kind: "api-image", edit: false, source: "builtin" };
	}
	if (/qwen-image-2512|qwen-image/.test(n)) {
		return { kind: "api-image", edit: false, source: "builtin" };
	}
	if (/sd-turbo|sdxl|sd-1\.5|z-image|^anima/.test(n)) {
		return { kind: "api-image", edit: false, source: "builtin" };
	}

	if (liveLabels.includes("upscaling") || liveLabels.includes("on-demand")) {
		return { kind: "upscale", source: "labels" };
	}
	if (liveLabels.includes("image")) {
		return {
			kind: "api-image",
			edit: liveLabels.includes("edit"),
			source: "labels",
		};
	}
	if (liveLabels.includes("video")) {
		return { kind: "video", source: "labels" };
	}
	if (liveLabels.includes("3d")) {
		return { kind: "3d", source: "labels" };
	}
	return undefined;
}
