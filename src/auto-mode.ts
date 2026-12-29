import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { type AutoConfig, insideTrusted, loadAutoConfig } from "./auto-config";
import { DecisionHistory, type DecisionReason, type Verdict } from "./auto-decision";
import {
	type ClassifierModel,
	classify,
	fingerprint,
	forbidsWrites,
	resolveClassifierModel,
} from "./classifier";
import { canAllowTrustedChange, extendsBranch, type Intent, type IntentCache, mayForbidWrites, updateIntentCache } from "./intent";
import { redactSecrets } from "./redact";
import { decideBash, isMutatingCommand } from "./shell";
import { absolutePath, bashCommand, stringField, type ToolCall, toolPaths } from "./tool-input";

/**
 * Third gate layer: classifier-based auto approval. index.ts runs it only after
 * guard.ts and policy.ts let a call through, so a deterministic refusal never
 * costs a model call.
 *
 * Modes (Shift+Tab, any time — also while the agent runs):
 *   Yolo  nothing is classified.
 *   Auto  deterministic allow order before any model call:
 *         (1) read-only commands and diagnostics (incl. read-only ssh),
 *         (2) allowCommands globs from auto-mode.json,
 *         (3) remote commands to trustedSshHosts, user-named hosts, or
 *             session-approved hosts,
 *         (4) consented workspace-local / trustedPaths / /tmp changes.
 *         Only remaining high-risk or unconsented actions go to the
 *         classifier model; approved hosts/dirs stick to the current branch.
 *   Plan  omp's plan mode. Mode changes apply to the very next tool call;
 *         omp refuses to enter or leave plan mode mid-turn, so that part waits
 *         for the turn to end, and a pending Plan already blocks file changes.
 * `/auto-mode readonly` locks every file mutation in every mode.
 *
 * Before the first mutation under a new user instruction, the instruction is
 * checked for an explicit "don't change anything"; the model is asked only
 * when the instruction contains a prohibition word. Verdicts are cached per
 * (instruction, action), so an action refused earlier is judged again once the
 * user says to go ahead.
 *
 * Subagents running in this process follow the main session's mode live.
 *
 * Classifier model: the first of @guard, @judge, @smol, else the session model.
 * Veto and verdict share one time budget that ends before omp's tool_call
 * timeout. A failed call (no key, timeout, HTTP error, unparseable answer)
 * blocks with the reason, and for 30 s further model-needing calls fail fast.
 *
 *   OMP_AUTO_MODE_TIMEOUT_MS   cap on that budget (default: tool_call timeout − 3 s)
 *   OMP_AUTO_MODE_READONLY=1   start every session with the read-only lock on
 *   OMP_AUTO_MODE_CONFIG       override path for auto-mode.json
 */

type Cycle = "yolo" | "auto" | "plan";
type Block = { block: true; reason: string };

interface SessionState {
	cycle: Cycle;
	readonly: boolean;
	/** omp refused the plan-mode transition as busy; retried when the run ends. */
	pendingPlan: "enter" | "exit" | undefined;
	history: DecisionHistory;
	/** instruction fingerprint → does it forbid file changes */
	forbids: Map<string, boolean>;
	/** instruction fingerprint + action → verdict */
	verdicts: Map<string, Verdict>;
	approvedHosts: Set<string>;
	approvedDirs: Set<string>;
	intentCache: IntentCache | undefined;
	autoAllowed: number;
	classified: number;
	allowed: number;
	blocked: number;
	errors: number;
	warned: boolean;
	cooldownUntil: number;
}

const NEXT: Record<Cycle, Cycle> = { yolo: "auto", auto: "plan", plan: "yolo" };
const MAX_VERDICTS = 256;
const MAX_FORBIDS = 64;
const COOLDOWN_MS = 30_000;
const PLAN_RETRIES = 20;

const sessions = new Map<string, SessionState>();
/** Shared by every in-process binding, so subagents can find the main session's mode. */
let mainSessionId: string | undefined;

function freshState(): SessionState {
	return {
		cycle: "auto",
		readonly: process.env.OMP_AUTO_MODE_READONLY === "1",
		pendingPlan: undefined,
		history: new DecisionHistory(),
		forbids: new Map(),
		verdicts: new Map(),
		approvedHosts: new Set(),
		approvedDirs: new Set(),
		intentCache: undefined,
		autoAllowed: 0,
		classified: 0,
		allowed: 0,
		blocked: 0,
		errors: 0,
		warned: false,
		cooldownUntil: 0,
	};
}

/** Keep mode choices and in-flight Plan transitions, but no branch decisions. */
function clearBranch(state: SessionState): void {
	state.history = new DecisionHistory();
	state.forbids.clear();
	state.verdicts.clear();
	state.approvedHosts.clear();
	state.approvedDirs.clear();
	state.intentCache = undefined;
	state.autoAllowed = state.classified = state.allowed = state.blocked = state.errors = 0;
	state.cooldownUntil = 0;
	state.warned = false;
}

function stateOf(ctx: ExtensionContext): SessionState {
	const key = ctx.sessionManager.getSessionId();
	let state = sessions.get(key);
	if (!state) {
		state = freshState();
		sessions.set(key, state);
	}
	return state;
}

/** Mode in force: a subagent follows the main session when it shares this process. */
function modeOf(ctx: ExtensionContext): SessionState {
	const own = stateOf(ctx);
	if (ctx.agent.kind !== "sub" || mainSessionId === undefined) return own;
	return sessions.get(mainSessionId) ?? own;
}

function remember<V>(map: Map<string, V>, key: string, value: V, max: number): void {
	if (map.size >= max) {
		const oldest = map.keys().next();
		if (!oldest.done) map.delete(oldest.value);
	}
	map.set(key, value);
}

function addCapped(set: Set<string>, values: readonly string[], max = 64): void {
	for (const value of values) {
		if (!value || set.has(value)) continue;
		if (set.size >= max) {
			const oldest = set.values().next();
			if (!oldest.done) set.delete(oldest.value);
		}
		set.add(value);
	}
}

function modeLabel(state: SessionState): string {
	if (state.readonly) return "Read-only";
	const base = state.cycle === "yolo" ? "Yolo" : state.cycle === "plan" ? "Plan" : "Auto";
	if (state.pendingPlan === "enter") return `${base} (after this turn)`;
	if (state.pendingPlan === "exit") return `${base} (plan ends after this turn)`;
	return base;
}

/** Reconcile a host snapshot without undoing a transition queued for the end of the turn. */
function syncModeStatus(ctx: ExtensionContext, planActive?: boolean): void {
	if (ctx.mode !== "tui" || !ctx.hasUI || ctx.agent.kind !== "main") return;
	const state = stateOf(ctx);
	if (planActive !== undefined && !state.pendingPlan) {
		if (planActive) state.cycle = "plan";
		else if (state.cycle === "plan") state.cycle = "auto";
	}
	// The built-in mode segment already shows an active Plan.
	const label = state.cycle === "plan" && !state.readonly && !state.pendingPlan ? undefined : modeLabel(state);
	ctx.ui.setStatus("auto-mode", label);
}

/** Make omp's plan mode match `state.cycle`; a busy refusal leaves it pending. */
async function applyPlan(ctx: ExtensionContext, state: SessionState): Promise<void> {
	const modes = ctx.sessionModes;
	const want = state.cycle === "plan";
	if (!modes || (modes.getState().plan.status === "active") === want) {
		state.pendingPlan = undefined;
		return;
	}
	const result = await modes.set({ mode: "plan", action: want ? "enter" : "exit" });
	if (result.ok) {
		state.pendingPlan = undefined;
		return;
	}
	if (result.code === "busy") {
		state.pendingPlan = want ? "enter" : "exit";
		return;
	}
	state.pendingPlan = undefined;
	// A refused Plan transition must never enable Yolo.
	state.cycle = result.state.plan.status === "active" ? "plan" : "auto";
	ctx.ui.notify(`plan mode: ${result.message}`, "warning");
}

async function setMode(ctx: ExtensionContext, cycle: Cycle, readonly: boolean): Promise<void> {
	const state = stateOf(ctx);
	state.cycle = cycle;
	state.readonly = readonly;
	await applyPlan(ctx, state);
	syncModeStatus(ctx);
}

async function cycleMode(ctx: ExtensionContext): Promise<void> {
	const state = stateOf(ctx);
	await setMode(ctx, state.readonly ? "yolo" : NEXT[state.cycle], false);
	ctx.ui.notify(`mode: ${modeLabel(state)}`, "info");
}

function isMutatingCall(call: ToolCall, command: string | undefined): boolean {
	if (command !== undefined) return isMutatingCommand(command);
	return (
		call.toolName === "write" ||
		call.toolName === "edit" ||
		call.toolName === "apply_patch" ||
		call.toolName === "ast_edit" ||
		call.toolName === "eval"
	);
}

type ActionDecision =
	| { skip: true; reason: DecisionReason }
	| { skip: false; text: string; hosts: string[]; dirs: string[] };

/** Deterministic pre-filter before calling the classifier model. */
function decideAction(
	call: ToolCall,
	command: string | undefined,
	cwd: string,
	config: AutoConfig,
	intent: Intent,
	state: SessionState,
	mutating: boolean,
): ActionDecision {
	const consent = canAllowTrustedChange(intent);
	if (command !== undefined) {
		const d = decideBash(command, {
			cwd,
			allowedDirs: [...config.trustedPaths, ...state.approvedDirs],
			trustedSshHosts: config.trustedSshHosts,
			okHosts: [...intent.userHosts, ...state.approvedHosts],
			allowCommands: config.allowCommands,
			consent,
		});
		const inspecting = intent.scope.permission === "review" || intent.scope.permission === "readonly";
		if (d.allow && (consent || (!mutating && (!inspecting || d.reason === "read-only")))) {
			return { skip: true, reason: d.reason };
		}
		return { skip: false, text: `bash: ${command}`, hosts: d.allow ? [] : d.hosts, dirs: [] };
	}
	if (call.toolName === "eval") {
		const language = stringField(call.input, "language") ?? "code";
		const code = stringField(call.input, "code") || JSON.stringify(call.input);
		return { skip: false, text: `eval (${language}): ${code}`, hosts: [], dirs: [] };
	}
	const paths = toolPaths(call).map(path => absolutePath(path, cwd));
	const trusted = [...config.trustedPaths, ...state.approvedDirs];
	const outside = paths.filter(abs => !insideTrusted(abs, cwd, trusted));
	if (consent && paths.length && !outside.length) return { skip: true, reason: "consented-local-change" };
	const dirs = [...new Set(outside.map(abs => dirname(abs)))];
	const target = paths.length ? JSON.stringify(paths) : stringField(call.input, "path") ?? "unknown target";
	return { skip: false, text: `${call.toolName}: ${target}`, hosts: [], dirs };
}

function lockReason(call: ToolCall, readonly: boolean): string {
	const what =
		call.toolName === "eval" ? "eval (it can write files)" : call.toolName === "bash" ? "this command (it mutates files)" : call.toolName;
	return readonly
		? `auto-mode readonly: ${what} is refused until the user runs /auto-mode readonly again. Only reads are allowed.`
		: `auto-mode: the user switched to Plan; ${what} is refused and plan mode starts when this turn ends. Describe the change instead of making it.`;
}

/** Host tool_call timeout minus a margin, capped by OMP_AUTO_MODE_TIMEOUT_MS. */
function gateBudget(pi: ExtensionAPI): number {
	let host = 30_000;
	try {
		// `pi.pi.settings` is the documented scope for registry handles.
		const value = Number(lookup("extensionHandlers.toolCallTimeoutMs")?.get(pi.pi.settings));
		if (Number.isFinite(value) && value > 0) host = value;
	} catch {
		// Registry unavailable: keep omp's default.
	}
	const cap = Number(process.env.OMP_AUTO_MODE_TIMEOUT_MS);
	return Math.max(1_000, Math.min(host - 3_000, cap > 0 ? cap : Number.POSITIVE_INFINITY));
}

export interface AutoMode {
	/** Block result for a tool call the current mode refuses, else undefined. */
	gate(call: ToolCall, ctx: ExtensionContext): Promise<Block | undefined>;
	/** Upstream safety checks run before gate; never retain their raw reason. */
	recordRefusal(call: ToolCall, ctx: ExtensionContext): void;
	/** Shift+Tab: Yolo → Auto → Plan → Yolo; from read-only back to Yolo. */
	cycle(ctx: ExtensionContext): Promise<void>;
}

export function registerAutoMode(pi: ExtensionAPI): AutoMode {
	const adoptMain = (ctx: ExtensionContext): void => {
		if (ctx.agent.kind !== "main") return;
		mainSessionId = ctx.sessionManager.getSessionId();
		syncModeStatus(ctx, ctx.sessionModes?.getState().plan.status === "active");
	};

	pi.on("session_start", (_event, ctx) => {
		sessions.set(ctx.sessionManager.getSessionId(), freshState());
		adoptMain(ctx);
	});
	const navigate = (ctx: ExtensionContext): void => {
		if (ctx.agent.kind === "main" && mainSessionId && mainSessionId !== ctx.sessionManager.getSessionId()) {
			const previous = sessions.get(mainSessionId);
			if (previous) clearBranch(previous);
		}
		clearBranch(stateOf(ctx));
		adoptMain(ctx);
	};
	pi.on("session_switch", (_event, ctx) => navigate(ctx));
	pi.on("session_branch", (_event, ctx) => navigate(ctx));
	pi.on("session_tree", (_event, ctx) => navigate(ctx));
	pi.on("session_clear", (_event, ctx) => clearBranch(stateOf(ctx)));
	pi.on("session_shutdown", (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		sessions.delete(id);
		if (mainSessionId === id) mainSessionId = undefined;
	});

	pi.on("mode_changed", (event, ctx) => {
		syncModeStatus(ctx, event.state.plan.status === "active");
	});

	pi.on("agent_end", (_event, ctx) => {
		const state = stateOf(ctx);
		if (!state.pendingPlan) return;
		let attempts = 0;
		const retry = (): void => {
			void applyPlan(ctx, state).then(
				() => {
					syncModeStatus(ctx);
					if (state.pendingPlan && ++attempts < PLAN_RETRIES) ctx.setTimeout(retry, 500);
				},
				error => ctx.ui.notify(`plan mode: ${error instanceof Error ? error.message : String(error)}`, "error"),
			);
		};
		// agent_end fires before the session reports idle; give it a tick.
		ctx.setTimeout(retry, 0);
	});

	const gate: AutoMode["gate"] = async (call, ctx) => {
		const state = stateOf(ctx);
		const mode = modeOf(ctx);
		const command = bashCommand(call);
		const mutating = isMutatingCall(call, command);

		if (!mutating && command === undefined) return undefined;
		const deny = (why: DecisionReason, reason: string): Block => {
			state.history.record(call.toolName, false, why);
			state.blocked++;
			return { block: true, reason };
		};
		const allow = (why: DecisionReason): undefined => {
			state.history.record(call.toolName, true, why);
			state.autoAllowed++;
			return undefined;
		};

		if (mutating && (mode.readonly || (mode.cycle === "plan" && mode.pendingPlan === "enter"))) {
			return deny(mode.readonly ? "read-only lock" : "pending Plan", lockReason(call, mode.readonly));
		}
		if (mode.cycle === "yolo") {
			state.history.record(call.toolName, true, "Yolo");
			return undefined;
		}

		const path = call.toolName === "write" ? stringField(call.input, "path") : undefined;
		// Direct peer messages are read-approved by omp. Do not exempt agent
		// controls (e.g. /model), process writes, or other internal resources.
		if (path && /^agent:\/\/[^/?#]+(?:\?progress)?$/.test(path)) return allow("peer message");
		const config = loadAutoConfig();
		// Only intent-independent reads may bypass checking the active branch.
		if (!mutating && command !== undefined) {
			if (!command.trim()) return undefined;
			const quick = decideBash(command, {
				cwd: ctx.cwd,
				allowedDirs: config.trustedPaths,
				trustedSshHosts: config.trustedSshHosts,
				okHosts: [],
				allowCommands: config.allowCommands,
				consent: false,
			});
			if (quick.allow && quick.reason === "read-only") return allow(quick.reason);
		}

		const branch = ctx.sessionManager.getBranch();
		if (state.intentCache && !extendsBranch(state.intentCache, branch)) clearBranch(state);
		state.intentCache = updateIntentCache(state.intentCache, branch);
		const intent = state.intentCache.intent;
		const { scope } = intent;
		const vetoReason = "auto-mode: the user requested no changes. Explain what would change; do not retry with another mutating tool.";
		if (mutating && scope.permission === "readonly") return deny("user veto", vetoReason);
		// omp enforces the Plan sandbox on local://; it is not a workspace change.
		if (path?.startsWith("local://") && ctx.sessionModes?.getState().plan.status === "active") return allow("Plan artifact");
		if (mutating && scope.permission === "review" && command === undefined && call.toolName !== "eval") {
			return deny("inspection only", "auto-mode: the user requested inspection, not changes. Report your findings instead.");
		}

		const decision = decideAction(call, command, ctx.cwd, config, intent, state, mutating);
		const userText = scope.choices ? `${scope.instruction}\n\nLater user choices:\n${scope.choices}` : scope.instruction;
		const needsVeto = mutating && mayForbidWrites(userText);
		if (decision.skip && !needsVeto) return allow(decision.reason);

		const deadline = Date.now() + gateBudget(pi);
		const id = ctx.sessionManager.getSessionId();
		const history = state.history;
		// A reply started on an abandoned branch must not authorize or repopulate the new one.
		const stale = (): boolean => state.history !== history || sessions.get(id) !== state || ctx.sessionManager.getSessionId() !== id;
		const abandoned: Block = { block: true, reason: "auto-mode: session or branch changed during classification; action not run." };
		const intentKey = fingerprint(JSON.stringify([state.intentCache.instructionAt, intent.instruction, scope, intent.answers]));
		const fail = (error: unknown, what: string): Block => {
			if (stale()) return abandoned;
			state.errors++;
			state.cooldownUntil = Date.now() + COOLDOWN_MS;
			const message = error instanceof Error ? redactSecrets(error.message) : "classifier error";
			pi.logger.warn("auto-mode classifier failed", { what, tool: call.toolName });
			if (!state.warned && ctx.hasUI) {
				state.warned = true;
				ctx.ui.notify(`auto-mode classifier unavailable: ${message}`, "warning");
			}
			return deny("classifier error", `auto-mode: classifier unavailable (${message}); the action was not run.`);
		};
		const classifierModel = (): ClassifierModel | Block => {
			if (Date.now() < state.cooldownUntil) {
				const seconds = Math.ceil((state.cooldownUntil - Date.now()) / 1000);
				return deny("classifier cooldown", `auto-mode: classifier failed recently (retry in ${seconds}s); action not run.`);
			}
			return resolveClassifierModel(ctx)?.model ?? deny(
				"no classifier",
				"auto-mode: no classifier model resolved; action not run. Configure modelRoles.guard or switch to Yolo with Shift+Tab.",
			);
		};

		if (needsVeto) {
			let forbids = state.forbids.get(intentKey);
			if (forbids === undefined) {
				const model = classifierModel();
				if ("block" in model) return model;
				try {
					forbids = await forbidsWrites(ctx, model, userText, deadline);
				} catch (error) {
					return fail(error, "intent veto");
				}
				if (stale()) return abandoned;
				remember(state.forbids, intentKey, forbids, MAX_FORBIDS);
			}
			if (forbids) return deny("user veto", vetoReason);
		}
		if (decision.skip) return allow(decision.reason);

		const key = `${intentKey}:${fingerprint(decision.text)}`;
		let verdict = state.verdicts.get(key);
		const source = verdict ? "cached" : "classifier";
		if (!verdict) {
			const model = classifierModel();
			if ("block" in model) return model;
			try {
				verdict = await classify(ctx, model, decision.text, intent, deadline, config);
			} catch (error) {
				return fail(error, "action verdict");
			}
			if (stale()) return abandoned;
			verdict.reason = redactSecrets(verdict.reason);
			remember(state.verdicts, key, verdict, MAX_VERDICTS);
			state.classified++;
		}
		const why: DecisionReason = `${source}: ${verdict.category}`;
		if (verdict.safe) {
			state.history.record(call.toolName, true, why);
			state.allowed++;
			addCapped(state.approvedHosts, decision.hosts);
			addCapped(state.approvedDirs, decision.dirs);
			return undefined;
		}
		return deny(why, `auto-mode blocked (${verdict.category}): ${verdict.reason}. The action was not run. Do not retry with another tool.`);
	};

	pi.registerCommand("auto-mode", {
		description: "Show or change the mode: on|off|plan|readonly [on|off]|history|reset",
		handler: async (args, ctx) => {
			const state = stateOf(ctx);
			const action = args.trim().toLowerCase();
			if (action === "on" || action === "auto") await setMode(ctx, "auto", false);
			else if (action === "off" || action === "yolo") await setMode(ctx, "yolo", false);
			else if (action === "plan") await setMode(ctx, "plan", false);
			else if (action === "readonly") state.readonly = !state.readonly;
			else if (action === "readonly on") state.readonly = true;
			else if (action === "readonly off") state.readonly = false;
			else if (action === "reset") clearBranch(state);
			else if (action === "history") {
				ctx.ui.notify(state.history.format(), "info");
				return;
			}
			syncModeStatus(ctx);
			const model = resolveClassifierModel(ctx)?.model;
			const config = loadAutoConfig();
			const configSummary = config.error
				? `config error: ${config.error}`
				: `config: ${config.path} (${config.trustedPaths.length} paths · ${config.trustedSshHosts.length} hosts · ${config.allowCommands.length} allow)`;
			ctx.ui.notify(
				[
					`mode: ${modeLabel(state)}`,
					`cooldown: ${state.cooldownUntil > Date.now() ? "on" : "off"}`,
					`classifier: ${model ? `${model.provider}/${model.id}` : "unresolved"}`,
					`auto-allowed ${state.autoAllowed} · classified ${state.classified} · allowed ${state.allowed} · blocked ${state.blocked} · errors ${state.errors}`,
					`approved ${state.approvedHosts.size} hosts · ${state.approvedDirs.size} dirs`,
					`cache ${state.verdicts.size} · budget ${Math.round(gateBudget(pi) / 1000)}s`,
					configSummary,
				].join(" · "),
				"info",
			);
		},
	});

	return {
		gate,
		cycle: cycleMode,
		recordRefusal(call, ctx) {
			const state = stateOf(ctx);
			state.history.record(call.toolName, false, call.toolName === "bash" ? "shell safety policy" : "protected write");
			state.blocked++;
		},
	};
}
