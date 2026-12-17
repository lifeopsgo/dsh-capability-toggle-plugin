import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { parse } from "yaml";
import { createScope, scopeOf } from "@deepseek-ai/dsh-scope";
import { randomUUID } from "node:crypto";
import z from "@deepseek-ai/schemastery";
//#region src/host/legacy-migration.ts
const EMPTY_DOCUMENT = {
	global: {},
	projects: {},
	sessions: {}
};
function mergeLegacyOverrides(current, legacy, completed = false) {
	if (completed) return current;
	const imported = documentOf(legacy) ?? EMPTY_DOCUMENT;
	return {
		global: {
			...imported.global,
			...current.global
		},
		projects: mergeBuckets(imported.projects, current.projects),
		sessions: mergeBuckets(imported.sessions, current.sessions)
	};
}
function readLegacyOverridesSyncResult() {
	let source;
	try {
		source = readFileSync(dshHomePath("settings.yaml.imported"), "utf8");
	} catch (error) {
		return error.code === "ENOENT" ? { status: "unavailable" } : { status: "invalid" };
	}
	return parseLegacyOverridesResult(source);
}
async function readLegacyOverrides() {
	let source;
	try {
		source = await readFile(dshHomePath("settings.yaml.imported"), "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return void 0;
		throw error;
	}
	return parseLegacyOverrides(source);
}
function parseLegacyOverridesResult(source) {
	let parsed;
	try {
		parsed = parse(source);
	} catch {
		return { status: "invalid" };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "invalid" };
	const legacy = parsed["capability-toggle"];
	if (legacy === void 0) return { status: "unavailable" };
	if (legacy === null || typeof legacy !== "object" || Array.isArray(legacy)) return { status: "invalid" };
	const document = documentOf(legacy);
	return document === void 0 ? { status: "invalid" } : {
		status: "available",
		value: document
	};
}
function parseLegacyOverrides(source) {
	const result = parseLegacyOverridesResult(source);
	return result.status === "available" ? result.value : void 0;
}
function documentOf(value) {
	const record = value;
	const global = record.global === void 0 ? {} : overrideMapOf(record.global);
	const projects = record.projects === void 0 ? {} : mapOfMaps(record.projects);
	const sessions = record.sessions === void 0 ? {} : mapOfMaps(record.sessions);
	if (global === void 0 || projects === void 0 || sessions === void 0) return void 0;
	return {
		global,
		projects,
		sessions
	};
}
function mergeBuckets(legacy, current) {
	const result = { ...legacy };
	for (const [key, overrides] of Object.entries(current)) result[key] = {
		...legacy[key] ?? {},
		...overrides
	};
	return result;
}
function mapOfMaps(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return void 0;
	const result = {};
	for (const [key, map] of Object.entries(value)) {
		const parsed = overrideMapOf(map);
		if (parsed !== void 0 && Object.keys(parsed).length > 0) result[key] = parsed;
	}
	return result;
}
function overrideMapOf(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return void 0;
	const entries = Object.entries(value);
	const result = {};
	for (const [key, state] of entries) if (state === "on" || state === "off") result[key] = state;
	return entries.length > 0 && Object.keys(result).length === 0 ? void 0 : result;
}
//#endregion
//#region src/shared/resolve.ts
/**
* Priority order applied on read: the first level with an explicit stance wins.
* This is also the display and write order, so it is the single source of truth
* the store (`WRITABLE_LEVELS`) and the panel (`levelsVisible`) both import — no
* level list is spelled out a second time.
*/
const LEVEL_PRIORITY = [
	"session",
	"project",
	"global"
];
const CALLABLE_KINDS = [
	"skill",
	"mcp",
	"tool"
];
/**
* Read one capability's stance at one level. A stored map omits `inherit`, so a
* missing key resolves to `inherit`.
* @param map - one level's override map.
* @param id - capability switch key.
* @returns the stored stance, or `inherit` when the level is silent.
*/
function stanceAt(map, id) {
	if (!Object.prototype.hasOwnProperty.call(map, id)) return "inherit";
	return map[id] ?? "inherit";
}
/**
* Resolve the effective stance for one capability across all levels. Session
* beats project beats global; a level that is `inherit` (or silent) falls
* through. When every level is silent the `fallback` decides — `on` for the
* capability families that are enabled by default (skill/mcp/tool/prompt/
* approval), `off` for the opt-in `guard` family that starts inactive.
* @param overrides - the three level maps.
* @param id - capability switch key.
* @param fallback - the stance when every level is silent (default `on`).
* @returns the winning explicit stance, or `fallback` when none is set.
*/
function resolveStance(overrides, id, fallback = "on") {
	for (const level of LEVEL_PRIORITY) {
		const stance = stanceAt(overrides[level] ?? {}, id);
		if (stance !== "inherit") return stance;
	}
	return fallback;
}
/**
* Whether one capability of a DEFAULT-ON family resolves to disabled. Uses the
* `on` fallback, so a silent capability is enabled and only an explicit merged
* `off` disables it. Not for `guard` rows — those default off; use
* {@link isGuardActive}.
* @param overrides - the three level maps.
* @param id - capability switch key.
* @returns `true` when the merged decision is `off`.
*/
function isDisabled(overrides, id) {
	return resolveStance(overrides, id, "on") === "off";
}
/**
* Whether one `guard` preset resolves to ACTIVE. Uses the `off` fallback, so a
* silent guard is inactive and only an explicit merged `on` activates it — the
* opt-in direction that keeps freshly-installed guards from tightening every
* agent until a user turns one on.
* @param overrides - the three level maps.
* @param id - guard switch key.
* @returns `true` when the merged decision is `on`.
*/
function isGuardActive(overrides, id) {
	return resolveStance(overrides, id, "off") === "on";
}
/**
* The complete set of capability ids that resolve to disabled, across a known
* id universe. Ids the caller does not list are not considered — a stored
* stance for an id no longer present is inert until the id reappears.
* @param overrides - the three level maps.
* @param ids - the known switch keys to evaluate.
* @returns the disabled ids, in the input order.
*/
function disabledIds(overrides, ids) {
	return ids.filter((id) => isDisabled(overrides, id));
}
/**
* Build the UI projection from an inventory and the layered overrides — the
* pure core of the per-row transform. Shared by the live-agent binding (which
* passes its per-agent guard-hit tally) and the no-live-agent fallback read
* (which has no running tally, so guard rows report zero hits). Keeping this a
* pure function is what lets the panel show persisted state even when no agent
* is currently bound: the effect a row reports is the store's layered read
* resolved against a known inventory, independent of whether enforcement is
* applied right now.
*
* A `guard` row is opt-in (default off): its resolved effect is ACTIVE
* (`isGuardActive`, off fallback) and it carries a hit count. Every other
* family is default-on: its effect is DISABLED (`isDisabled`, on fallback).
* The two counters pair up by family: `hitCount` answers "did this safety rule
* fire?" and rides only guard rows, while `callCount` answers "how much did the
* model actually use this?" and rides only the callable families
* ({@link CALLABLE_KINDS}) — `prompt` and `approval` rows are assembled or
* consulted rather than called, so they carry neither. Both flags are always
* present on the wire; only the one matching the kind is meaningful.
*
* @param descriptors - the full (pristine) capability inventory to render.
* @param overrides - the three level maps resolved for this scope.
* @param projectKey - the project root the project level binds to (`''` none).
* @param guardHits - optional per-guard hit tally; absent → 0 for every guard.
* @param callHits - optional per-capability call tally; absent → 0 for every
*   callable row, the value an idle (no live agent) read reports.
* @returns the projection the composer panel renders.
*/
function buildProjection(descriptors, overrides, projectKey, guardHits, callHits) {
	return {
		rows: descriptors.map((d) => {
			const levels = {
				session: stanceAt(overrides.ownSession ?? overrides.session, d.id),
				project: stanceAt(overrides.project, d.id),
				global: stanceAt(overrides.global, d.id)
			};
			if (d.kind === "guard") return {
				...d,
				levels,
				disabled: isGuardActive(overrides, d.id),
				hitCount: guardHits?.get(d.id) ?? 0
			};
			if (CALLABLE_KINDS.includes(d.kind)) return {
				...d,
				levels,
				disabled: isDisabled(overrides, d.id),
				callCount: callHits?.get(d.id) ?? 0
			};
			return {
				...d,
				levels,
				disabled: isDisabled(overrides, d.id)
			};
		}),
		projectKey
	};
}
//#endregion
//#region src/host/lineage.ts
function sessionChain(parentOf, sessionId) {
	const chain = [sessionId];
	const seen = /* @__PURE__ */ new Set([sessionId]);
	let cursor = sessionId;
	for (;;) {
		const parent = parentOf.get(cursor);
		if (parent === void 0 || seen.has(parent)) return chain;
		seen.add(parent);
		chain.unshift(parent);
		cursor = parent;
	}
}
function mergeSessionStances(maps) {
	const merged = {};
	for (const map of maps) if (map !== void 0) Object.assign(merged, map);
	return merged;
}
//#endregion
//#region src/host/store.ts
var OverrideStore = class {
	ctx;
	config;
	legacy;
	constructor(ctx, config, legacy) {
		this.ctx = ctx;
		this.config = config;
		this.legacy = legacy;
	}
	read() {
		const current = {
			global: this.config.global.get() ?? {},
			projects: this.config.projects.get() ?? {},
			sessions: this.config.sessions.get() ?? {}
		};
		return this.legacy === void 0 || this.config.legacyMigrationCompleted.get() === true ? current : mergeLegacyOverrides(current, this.legacy);
	}
	layeredChain(projectKey, chain) {
		const doc = this.read();
		return {
			session: mergeSessionStances(chain.map((id) => doc.sessions[id])),
			ownSession: doc.sessions[chain[chain.length - 1] ?? ""] ?? {},
			project: projectKey === "" ? {} : doc.projects[projectKey] ?? {},
			global: doc.global
		};
	}
	async migrateLegacy(source) {
		if (this.config.legacyMigrationCompleted.get() === true) return false;
		const legacy = source ?? this.legacy ?? await readLegacyOverrides();
		if (legacy === void 0) return false;
		let migrated = false;
		await this.ctx.configEditor.edit(this.entry(), (current) => {
			const existing = configOf(current);
			if (existing.legacyMigrationCompleted) return rawOf(existing);
			const next = mergeLegacyOverrides(existing, legacy);
			migrated = true;
			return rawOf({
				...next,
				legacyMigrationCompleted: true
			});
		});
		return migrated;
	}
	async set(selector, id, state) {
		await this.persist(selector, (map) => writeMap(map, id, state));
	}
	async setMany(selector, ids, state) {
		if (ids.length === 0) return;
		await this.persist(selector, (map) => {
			let next = map;
			for (const id of ids) next = writeMap(next, id, state);
			return next;
		});
	}
	entry() {
		const entry = this.ctx.configEditor.entries().find((row) => row.options.id === "dsh-capability-toggle-plugin");
		if (entry === void 0) throw new Error("capability-toggle configuration entry is unavailable");
		return entry;
	}
	async persist(selector, transform) {
		await this.ctx.configEditor.edit(this.entry(), (current) => {
			const existing = configOf(current);
			return rawOf(nextDocument(existing.legacyMigrationCompleted || this.legacy === void 0 ? existing : {
				...mergeLegacyOverrides(existing, this.legacy),
				legacyMigrationCompleted: true
			}, selector, transform));
		});
	}
};
function configOf(current) {
	const doc = current;
	return {
		global: doc.global ?? {},
		projects: doc.projects ?? {},
		sessions: doc.sessions ?? {},
		legacyMigrationCompleted: doc.legacyMigrationCompleted === true
	};
}
function rawOf(document) {
	return {
		global: document.global,
		projects: document.projects,
		sessions: document.sessions,
		legacyMigrationCompleted: document.legacyMigrationCompleted
	};
}
function nextDocument(doc, selector, transform) {
	if (selector.level === "global") return {
		...doc,
		global: transform(doc.global)
	};
	const bucket = selector.level === "project" ? doc.projects : doc.sessions;
	const nextMap = transform(bucket[selector.key] ?? {});
	const nextBucket = { ...bucket };
	if (Object.keys(nextMap).length === 0) delete nextBucket[selector.key];
	else nextBucket[selector.key] = nextMap;
	const field = selector.level === "project" ? "projects" : "sessions";
	return {
		...doc,
		[field]: nextBucket
	};
}
function writeMap(map, id, state) {
	const next = { ...map };
	if (state === "inherit") delete next[id];
	else next[id] = state;
	return next;
}
const WRITABLE_LEVELS = LEVEL_PRIORITY;
//#endregion
//#region src/host/prompt.ts
/** Prefix for a prompt-section gate switch id: `prompt:section:<name>`. */
const SECTION_PREFIX = "prompt:section:";
/** Prefix for a prompt-context gate switch id: `prompt:context:<name>`. */
const CONTEXT_PREFIX = "prompt:context:";
/**
* The single coarse runtime-context suppressor switch id. Unlike the other
* prompt ids (`prompt:section:<name>` / `prompt:context:<name>`, 3 segments,
* each targeting one or more registry entries), this is an intentionally bare
* 2-segment singleton: it shadows no specific name, it toggles the all-or-
* nothing `suppressRuntimeContext()` seam, so there is no `<name>` to carry.
*/
const RUNTIME_SUPPRESS_ID = "prompt:runtime";
/**
* Curated allowlist of safe-to-gate SECTIONS. Orders mirror the framework's own
* registrations so the shadow lands at the same ordinal (irrelevant once empty,
* but keeps the intent legible).
*/
const SECTION_GATES = [{
	id: "deployment:persona",
	targets: [["deployment:persona-prefix", 0], ["deployment:persona-suffix", 10200]],
	key: "persona"
}];
/**
* Curated allowlist of safe-to-gate CONTEXTS (runtime-context snapshots). These
* only change what the model is told; the sandbox/approval services still run.
*/
const CONTEXT_GATES = [{
	id: "sandbox:policy",
	targets: [["sandbox:policy", 110]],
	key: "sandbox"
}, {
	id: "approval:policy",
	targets: [["approval:policy", 115]],
	key: "approval"
}];
/** Build the `prompt:section:<name>` switch id. */
function sectionId(registryName) {
	return `${SECTION_PREFIX}${registryName}`;
}
/** Build the `prompt:context:<name>` switch id. */
function contextId(registryName) {
	return `${CONTEXT_PREFIX}${registryName}`;
}
async function collectPromptSurface(ctx, scope, onDrift) {
	if (scope === void 0) return {
		rows: [],
		mcpServers: []
	};
	const system = ctx.get("systemPrompt");
	if (system === void 0) return {
		rows: [],
		mcpServers: []
	};
	const runtimeRow = {
		id: RUNTIME_SUPPRESS_ID,
		name: "runtime",
		description: "",
		kind: "prompt"
	};
	let assembly;
	try {
		assembly = await system.assemble({ scope });
	} catch (error) {
		onDrift?.("prompt.assemble.error", `capability-toggle: systemPrompt.assemble() failed (${error instanceof Error ? error.message : String(error)}); the prompt family will offer only the runtime suppressor.`);
		return {
			rows: [runtimeRow],
			mcpServers: []
		};
	}
	const sectionNames = /* @__PURE__ */ new Set();
	const contextNames = /* @__PURE__ */ new Set();
	try {
		const sections = assembly?.sections;
		const contexts = assembly?.contexts;
		if (!Array.isArray(sections) || !Array.isArray(contexts)) throw new Error("sections or contexts is not an array");
		for (const section of sections) sectionNames.add(section.name);
		for (const context of contexts) contextNames.add(context.name);
	} catch (error) {
		onDrift?.("prompt.assemble.shape", `capability-toggle: systemPrompt.assemble() returned a malformed surface (${error instanceof Error ? error.message : String(error)}); the prompt family will offer only the runtime suppressor.`);
		return {
			rows: [runtimeRow],
			mcpServers: []
		};
	}
	const rows = [];
	for (const gate of SECTION_GATES) if (gate.targets.some(([name]) => sectionNames.has(name))) rows.push({
		id: sectionId(gate.id),
		name: gate.key,
		description: gate.targets.map(([name]) => name).join(", "),
		kind: "prompt"
	});
	for (const gate of CONTEXT_GATES) if (gate.targets.some(([name]) => contextNames.has(name))) rows.push({
		id: contextId(gate.id),
		name: gate.key,
		description: gate.targets.map(([name]) => name).join(", "),
		kind: "prompt"
	});
	rows.push(runtimeRow);
	const mcpServers = /* @__PURE__ */ new Set();
	for (const name of sectionNames) {
		const match = /^mcp:([A-Za-z0-9_-]{1,32})(?::tools)?$/.exec(name);
		if (match !== null) mcpServers.add(match[1]);
	}
	return {
		rows,
		mcpServers: [...mcpServers]
	};
}
/**
* Try one best-effort shadow registration. Registration can throw for reasons
* outside the plugin's control; a cosmetic shadow must never abort the rest of
* reconcile — the gates installed after the sweep would be silently skipped —
* so report the skipped shadow through the drift sink and return undefined.
*
* @param register - performs the registration and returns its disposer.
* @param onDrift - optional warn-once sink for the skipped-shadow report.
* @param what - human label naming the shadow for the report.
* @returns the disposer on success, or undefined when registration threw.
*/
function attemptShadow(register, onDrift, what) {
	try {
		return register();
	} catch (error) {
		onDrift?.("prompt.shadow.register", `capability-toggle: shadow for ${what} could not be registered: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
}
/**
* Apply prompt-gate enforcement for one scope: for every disabled prompt switch,
* register the matching empty shadow (section/context) or the runtime
* suppressor. Each returns a Cordis disposer, collected by the caller.
*
* MUST be called on a SCOPED context (never the host root): prompt switches are
* per-agent, and an empty global shadow would affect every agent. The caller
* gates on `scope !== undefined` before invoking.
*
* ERROR-TOLERANT: registration can throw; a failure is reported through
* `onDrift` and skipped so the remaining gates still apply.
*
* @param scopedCtx - the agent's scoped context.
* @param descriptors - this scope's promptable inventory.
* @param disabledIds - switch ids resolved to disabled.
* @param onDrift - optional warn-once sink for skipped shadows.
* @returns disposers for every shadow/suppressor successfully installed.
*/
function applyPromptGates(scopedCtx, descriptors, disabledIds, onDrift) {
	const disposers = [];
	const system = scopedCtx.get("systemPrompt");
	if (system === void 0) return disposers;
	const applied = /* @__PURE__ */ new Set();
	const applyGate = (gateId) => {
		if (applied.has(gateId)) return;
		applied.add(gateId);
		if (gateId === "prompt:runtime") {
			const dispose = attemptShadow(() => system.suppressRuntimeContext(), onDrift, "runtime-context suppressor");
			if (dispose !== void 0) disposers.push(dispose);
			return;
		}
		if (gateId.startsWith(SECTION_PREFIX)) {
			const id = gateId.slice(15);
			const spec = SECTION_GATES.find((g) => g.id === id);
			for (const [registryName, order] of spec?.targets ?? [[id, 0]]) {
				const dispose = attemptShadow(() => system.section({
					name: registryName,
					order,
					text: ""
				}), onDrift, `prompt section "${registryName}"`);
				if (dispose !== void 0) disposers.push(dispose);
			}
			return;
		}
		if (gateId.startsWith(CONTEXT_PREFIX)) {
			const id = gateId.slice(15);
			const spec = CONTEXT_GATES.find((g) => g.id === id);
			for (const [registryName, order] of spec?.targets ?? [[id, 100]]) {
				const dispose = attemptShadow(() => system.context({
					name: registryName,
					order,
					text: ""
				}), onDrift, `prompt context "${registryName}"`);
				if (dispose !== void 0) disposers.push(dispose);
			}
		}
	};
	for (const d of descriptors) {
		if (d.kind !== "prompt" || !disabledIds.has(d.id)) continue;
		applyGate(d.id);
	}
	for (const id of disabledIds) {
		if (applied.has(id)) continue;
		if (id === "prompt:runtime" || SECTION_GATES.some((g) => sectionId(g.id) === id) || CONTEXT_GATES.some((g) => contextId(g.id) === id)) applyGate(id);
	}
	return disposers;
}
//#endregion
//#region src/host/approval.ts
/**
* The sole approval-family switch id. Like `prompt:runtime` it is an
* intentionally bare singleton: it gates one all-or-nothing behavior (lock this
* agent's approvals), so it carries no `<name>` segment. The `:policy` suffix
* reads as "the approval policy gate" and keeps it clear of the `approval/…`
* event namespace.
*/
const APPROVAL_GATE_ID = "approval:policy";
/**
* Whether the deployment loaded the approval service. Non-strict `get` returns
* undefined instead of throwing when the service is absent, so this is a safe
* presence probe from a context that does not inject `approval`.
* @param ctx - any context.
* @returns true when `ctx.approval` is resolvable.
*/
function approvalAvailable(ctx) {
	return ctx.get("approval", false) !== void 0;
}
/**
* The approval-family inventory: one row when the approval service is present,
* none otherwise. Pure read — registers nothing.
* @param ctx - a context whose service presence reflects the deployment.
* @returns a single-element array, or an empty array when approval is absent.
*/
function collectApprovalGate(ctx) {
	if (!approvalAvailable(ctx)) return [];
	return [{
		id: APPROVAL_GATE_ID,
		name: "policy",
		description: "Allow approval escalation for this agent. When off, every approval request is auto-rejected (no interactive prompt, no sandbox elevation).",
		kind: "approval"
	}];
}
/**
* Install the approval lock on a scoped context when the gate is disabled.
*
* Registration MUST go through a context carrying the agent's scope tag so the
* `approval/request` listener is filtered to this agent only. The caller (the
* agent binding) guarantees this by passing its `scopedCtx`, and by only
* calling this when the agent has a real scope — a listener registered on the
* global layer would intercept every agent's approvals.
*
* @param scopedCtx - the agent-scoped context (its scope tag filters dispatch).
* @param disabled - the switch ids resolved to disabled for this agent.
* @returns a disposer array: one entry that removes the listener when the gate
*   is disabled, empty when it is on (nothing installed).
*/
function applyApprovalGate(scopedCtx, disabled) {
	if (!disabled.has("approval:policy")) return [];
	if (!approvalAvailable(scopedCtx)) return [];
	return [scopedCtx.on("approval/request", () => Promise.resolve("rejected"), { prepend: true })];
}
//#endregion
//#region src/host/guards.ts
/** The `guard:<name>` id namespace, disjoint from skill/mcp/tool/prompt/approval. */
function guardId(name) {
	return `guard:${name}`;
}
/** Coerce one argument field to a string; anything non-string reads as `''`. */
function argStr(args, key) {
	const v = args[key];
	return typeof v === "string" ? v : "";
}
const SHELL_TOOLS = /* @__PURE__ */ new Set(["bash", "pwsh"]);
const STR_REPLACE_EDITOR = "str_replace_editor";
/** The file-mutating tool names, denied wholesale by the read-only preset. */
const FILE_WRITE_TOOLS = /* @__PURE__ */ new Set(["write", "edit"]);
const EDITOR_READ_COMMANDS = /* @__PURE__ */ new Set(["view"]);
/**
* Common file-mutating SHELL invocations the read-only preset also blocks, so a
* shell call cannot trivially route around the native file-write tools with
* `sed -i` / `tee` / `dd of=`. This is a HIGH-PRECISION subset, deliberately not
* exhaustive: it targets the three canonical in-place writers with near-zero
* false positives (`tee`, `sed -i`, `dd … of=`) and intentionally does NOT try
* to catch shell redirection (`>`, `>>`) — redirection's false-positive surface
* (`2>&1`, `>/dev/null`, a `>` inside a quoted string) is too wide to deny on,
* and readonly is defense-in-depth, not a sealed sandbox (see the preset
* description). A determined `python -c "open(...,'w')"`, a heredoc, or an MCP
* write tool is out of scope by design.
*/
const READONLY_SHELL_WRITE = /\btee\b|\bsed\s+-i|\bdd\b[^\n]{0,2000}?\bof=/;
const PS_READONLY_WRITE = new RegExp(String.raw`(?:^|[;|&({=\r\n])[ \t]*(?:&[ \t]*)?\$?\(?[ \t]*["']?[ \t]*(?:Set-Content|Add-Content|Clear-Content|Out-File|New-Item|Export-Csv)\b` + String.raw`|(?:^|[;|&({=\r\n])[ \t]*(?:ni|clc|epcsv)\b`, "i");
/** Tool names that reach the network directly (not via a shell). */
const NETWORK_TOOLS = /* @__PURE__ */ new Set(["web_search", "web_fetch"]);
/**
* Dangerous shell fragments: recursive/forced rm, raw disk writes, mkfs, world
* writable chmod, piping a download straight into a shell, a fork bomb, or
* clobbering a block device.
*/
const SHELL_GAP = String.raw`[^;|&]{0,8000}?`;
const SHELL_REST = String.raw`[^\n|&;]{0,8000}?`;
const PS_GAP = String.raw`(?:[^\n;|` + "`" + String.raw`]|` + "`" + String.raw`\r?\n){0,8000}?`;
const PS_DELETE_TAIL = String.raw`-(?:R(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?|Fo(?:r(?:c(?:e)?)?)?)\b`;
const DANGEROUS_SHELL = new RegExp(String.raw`(?<![-\w])\brm\b${SHELL_GAP}(?:--(?:recursive|force)\b|-\w*[rRfF]\w*\b)` + String.raw`|\bdd\b${SHELL_GAP}\b(?:if|of)=` + String.raw`|\bmkfs\b|\bmke2fs\b|\bshred\b` + String.raw`|\bchmod\s+(?:-R\s+)?(?:0?777\b|ugo\+rwx\b|a\+rwx\b)` + String.raw`|\|\s*(?:sudo\s+)?(?:\S{0,200}\/)?(?:sh|bash)\b` + String.raw`|\|\s*(?:sudo\s+)?\S{0,200}\/env\s+bash\b` + String.raw`|:\s*\(\s*\)\s*\{\s*:\s*\|\s*:` + String.raw`|>\s*\/dev\/(sd|nvme|disk)|\btee\s+\/dev\/(sd|nvme|disk)`);
const PS_DANGEROUS = new RegExp(String.raw`\b(?:Format-Volume|Clear-Disk|Stop-Computer|Restart-Computer)\b` + String.raw`|\bRemove-Item\b${PS_GAP}${PS_DELETE_TAIL}` + String.raw`|(?:^|[;|&({=\r\n])[ \t]*(?:rm|del|ri|rmdir|erase|rd)\b${PS_GAP}${PS_DELETE_TAIL}`, "i");
const SHELL_ARGUMENT = String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|&"']{1,500})`;
const PS_ENCODED = new RegExp(String.raw`\b(?:pwsh|powershell)(?:\.exe)?(?:[ \t]+-(?:(?:ExecutionPolicy|ep|WindowStyle|w|InputFormat|if|OutputFormat|of)[ \t]+(?![ \t]*-)${SHELL_ARGUMENT}|[a-z]\w*))*[ \t]+-e(?:n(?:c(?:o(?:d(?:e(?:d(?:command)?)?)?)?)?)?)?\b`, "i");
const GIT_SEP = String.raw`\s+`;
const GIT_PREFIX = String.raw`\bgit(?:${GIT_SEP}(?:(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))${GIT_SEP}${SHELL_ARGUMENT}|--[^\s;|&"']{0,200}(?:="[^"\r\n]{0,300}"|='[^'\r\n]{0,300}')?)){0,50}?${GIT_SEP}`;
const DESTRUCTIVE_GIT = new RegExp(String.raw`${GIT_PREFIX}(?:push\b${SHELL_REST}(?:--force\b|--force-with-lease\b|--mirror\b|--delete\b|-f\b)|reset\b${SHELL_REST}--hard\b|clean\s+-\w{0,10}f|branch\s+-D\b)`);
/** Outbound-network shell fragments. */
const NETWORK_CMD = new RegExp(String.raw`\b(curl|wget)\b|${GIT_PREFIX}push\b|\bnpm\b[^\n;|&]{0,500}\bpublish\b|\bscp\b`);
const PS_NETWORK = /\b(?:Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|iwr|irm)\b/i;
/**
* Secret-bearing path fragments: dotenv files, private keys, credential stores,
* cloud/ssh credential dirs. Each token is anchored on a boundary that holds
* both for a bare `file_path` (start or a separator) AND for a token embedded in
* a shell command (a preceding space, quote, `=`, or `:`), so `rm -rf .env` and
* `cat .env.local` match while ordinary words (`environment`, `prevent`,
* `README.md`) do not. The separator classes admit `\` as well as `/`, since a
* `pwsh` command carries native Windows paths.
*/
const SECRET_PATH = /(?:^|[\s/"'=:\\])\.env(?:\.[\w.-]+)?\b|\.pem\b|\bid_rsa\b|\bid_ed25519\b|\bcredentials(?:\.\w+)?\b|\.aws[\\/]credentials|(?:^|[\s/"'=:\\])\.ssh[\\/]/i;
function shellCommandMatches(name, args, perShell) {
	if (!SHELL_TOOLS.has(name)) return false;
	const command = argStr(args, "command").replace(/[ \t]+/g, " ");
	return perShell[name].some((pattern) => pattern.test(command));
}
/**
* The shipped guard presets, in evaluation order. `deny` presets precede `ask`
* presets so a hard block wins over a confirmation when both would match one
* call. Within an action the order is stable.
*/
const GUARD_PRESETS = [
	{
		id: guardId("readonly"),
		name: "readonly",
		description: "Read-only mode: block file write/create/edit tools and common in-place shell writers (tee, sed -i, dd of=). Defense-in-depth, not a sealed sandbox — exotic shell writes and MCP write tools are out of scope.",
		action: "deny",
		reason: "Blocked by the \"readonly\" guard preset: file writes/edits are disabled for this agent. Turn the readonly guard off to allow edits.",
		matches: (name, args) => {
			if (FILE_WRITE_TOOLS.has(name)) return true;
			if (name === STR_REPLACE_EDITOR) return !EDITOR_READ_COMMANDS.has(argStr(args, "command"));
			return shellCommandMatches(name, args, {
				bash: [READONLY_SHELL_WRITE],
				pwsh: [READONLY_SHELL_WRITE, PS_READONLY_WRITE]
			});
		}
	},
	{
		id: guardId("protect-secrets"),
		name: "protect-secrets",
		description: "Block reads/writes and shell access to secret files (.env, keys, credentials).",
		action: "deny",
		reason: "Blocked by the \"protect-secrets\" guard preset: this call touches a secret-bearing path (.env, private key, or credentials). Turn the protect-secrets guard off to allow it.",
		matches: (name, args) => {
			if (SECRET_PATH.test(argStr(args, "file_path"))) return true;
			if (SECRET_PATH.test(argStr(args, "path"))) return true;
			if (SECRET_PATH.test(argStr(args, "include"))) return true;
			const globPattern = argStr(args, "pattern");
			if (globPattern && name === "glob" && SECRET_PATH.test(globPattern.replace(/[*?[\]{}]/g, ""))) return true;
			return shellCommandMatches(name, args, {
				bash: [SECRET_PATH],
				pwsh: [SECRET_PATH]
			});
		}
	},
	{
		id: guardId("dangerous-shell"),
		name: "dangerous-shell",
		description: "Confirm dangerous shell commands (rm -rf, dd, mkfs, curl | sh, fork bombs).",
		action: "ask",
		reason: "The \"dangerous-shell\" guard flagged this command for confirmation.",
		matches: (name, args) => shellCommandMatches(name, args, {
			bash: [DANGEROUS_SHELL],
			pwsh: [
				DANGEROUS_SHELL,
				PS_DANGEROUS,
				PS_ENCODED
			]
		})
	},
	{
		id: guardId("no-destructive-git"),
		name: "no-destructive-git",
		description: "Confirm destructive git (push --force, reset --hard, clean -fd, branch -D).",
		action: "ask",
		reason: "The \"no-destructive-git\" guard flagged this git command for confirmation.",
		matches: (name, args) => shellCommandMatches(name, args, {
			bash: [DESTRUCTIVE_GIT],
			pwsh: [DESTRUCTIVE_GIT]
		})
	},
	{
		id: guardId("no-network"),
		name: "no-network",
		description: "Confirm outbound network (web search/fetch, curl/wget, git push, npm publish).",
		action: "ask",
		reason: "The \"no-network\" guard flagged this outbound-network action for confirmation.",
		matches: (name, args) => {
			if (NETWORK_TOOLS.has(name)) return true;
			return shellCommandMatches(name, args, {
				bash: [NETWORK_CMD],
				pwsh: [
					NETWORK_CMD,
					PS_NETWORK,
					PS_ENCODED
				]
			});
		}
	}
];
/** The full guard id universe, for the resolver and projection. */
const GUARD_IDS = GUARD_PRESETS.map((p) => p.id);
/**
* The guard inventory rows. Guards are always offered (the `tools/pre-execute`
* seam is core to the tool runtime, always present); their opt-in default is
* expressed by the resolver fallback, not by hiding the rows.
* @returns one descriptor per shipped preset, in evaluation order.
*/
function collectGuards() {
	return GUARD_PRESETS.map((p) => ({
		id: p.id,
		name: p.name,
		description: p.description,
		kind: "guard",
		guardAction: p.action
	}));
}
/**
* Pure guard evaluation: the first active preset (deny presets first) whose
* predicate matches a call decides it. No live agent, no ctx — the entire
* matching core is exercised by unit tests through this function.
* @param active - the guard ids resolved active for this agent.
* @param name - the pending call's tool name.
* @param args - the pending call's parsed arguments (any shape; coerced).
* @returns the decisive hit, or null when no active preset matches (→ allow).
*/
function evaluateGuards(active, name, args) {
	const argObj = args !== null && typeof args === "object" ? args : {};
	for (const action of ["deny", "ask"]) for (const preset of GUARD_PRESETS) {
		if (preset.action !== action) continue;
		if (!active.has(preset.id)) continue;
		if (!preset.matches(name, argObj)) continue;
		const decision = action === "deny" ? {
			kind: "deny",
			reason: preset.reason
		} : {
			kind: "ask",
			reason: preset.reason
		};
		return {
			id: preset.id,
			decision
		};
	}
	return null;
}
/**
* Install the guard enforcement listener on a scoped context when at least one
* preset is active. A single scoped `tools/pre-execute` listener runs the pure
* `evaluateGuards` over each call; a decisive match counts a hit (via `onHit`)
* and returns its decision, otherwise the call passes through with `next()`.
*
* PREPEND: the decision must win over any later pre-execute listener, so we
* register at the head. SCOPE: the caller passes the agent's scoped context and
* only calls this with a real scope, so the listener is filtered to this agent.
*
* @param scopedCtx - the agent-scoped context (its scope tag filters dispatch).
* @param active - the guard ids resolved active for this agent.
* @param onHit - invoked with the preset id each time a call is denied/asked.
* @param confirmer - optional blocking user-confirmation channel; when present,
*   the user's answer wins over the preset's fixed action.
* @returns a disposer array: one listener disposer when any guard is active,
*   empty when none are (nothing installed).
*/
function applyGuards(scopedCtx, active, onHit, confirmer) {
	if (active.size === 0) return [];
	return [scopedCtx.on("tools/pre-execute", (exec, next) => {
		let hit;
		try {
			hit = evaluateGuards(active, exec.name, exec.arguments);
		} catch {
			return Promise.resolve({
				kind: "deny",
				reason: "Blocked: a guard preset failed to evaluate this call, so it was denied (fail closed)."
			});
		}
		if (hit === null) return next();
		try {
			onHit(hit.id);
		} catch {}
		if (confirmer === void 0) return Promise.resolve(hit.decision);
		const argObj = exec.arguments !== null && typeof exec.arguments === "object" ? exec.arguments : {};
		return confirmer({
			toolName: exec.name,
			args: argObj,
			hit,
			signal: exec.signal
		}).then((answer) => {
			if (answer === "allow") return next();
			if (answer === "deny") return {
				kind: "deny",
				reason: `Blocked: the user denied this call (guard "${hit.id}").`
			};
			return hit.decision;
		}, () => ({
			kind: "deny",
			reason: "Blocked: the guard confirmation channel failed, so this call was denied (fail closed)."
		}));
	}, { prepend: true })];
}
//#endregion
//#region src/host/inventory.ts
/** Prefix marking an MCP public tool name; capture group 1 is the server. */
const MCP_NAME = /^mcp__([A-Za-z0-9_-]{1,32})__/;
const MCP_GROUP_ID = /^mcp:[A-Za-z0-9_-]{1,32}$/;
/**
* The shared resource tools `dsh-mcp-resources` registers for every configured
* server. Each takes the target server as its `server` argument, so a call
* through one of them reaches that server — it must attribute to the server's
* `mcp:<server>` switch, not to the shared tool row.
*/
const MCP_RESOURCE_TOOLS = /* @__PURE__ */ new Set([
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource"
]);
const SKILL_TOOL_NAME = "skill";
const RUN_CODE_NAME = "run_code";
/** Build the `skill:<name>` switch id. */
function skillId(name) {
	return `skill:${name}`;
}
/** Build the `mcp:<server>` switch id. */
function mcpId(server) {
	return `mcp:${server}`;
}
/** Build the `tool:<name>` switch id. */
function toolId(name) {
	return `tool:${name}`;
}
function mcpServersInCall(name, knownServers) {
	return knownServers.filter((server) => name.startsWith(`mcp__${server}__`));
}
function mcpServerOf(name, knownServers) {
	if (knownServers !== void 0) {
		let best;
		for (const server of mcpServersInCall(name, knownServers)) if (best === void 0 || server.length > best.length) best = server;
		if (best !== void 0) return best;
	}
	return MCP_NAME.exec(name)?.[1];
}
function attributeCall(name, args, knownServers) {
	if (name === SKILL_TOOL_NAME) {
		const skillName = args?.name;
		return typeof skillName === "string" && skillName !== "" ? skillId(skillName) : void 0;
	}
	if (MCP_RESOURCE_TOOLS.has(name)) {
		const server = args?.server;
		return typeof server === "string" && server !== "" ? mcpId(server) : toolId(name);
	}
	const server = mcpServerOf(name, knownServers);
	return server !== void 0 ? mcpId(server) : toolId(name);
}
async function collectInventorySnapshot(ctx, scope, cwd, onDrift) {
	const skills = await collectSkills(ctx, scope, cwd, onDrift);
	const promptSurface = await collectPromptSurface(ctx, scope, onDrift);
	const { mcps, tools } = collectTools(ctx, scope, onDrift, promptSurface.mcpServers);
	const prompts = promptSurface.rows;
	const approval = collectApprovalGate(ctx);
	const guards = collectGuards();
	return {
		descriptors: [
			...skills,
			...mcps,
			...tools,
			...prompts,
			...approval,
			...guards
		],
		mcpServers: promptSurface.mcpServers
	};
}
/** Skill rows: one per model-invocable skill, sorted by name. */
async function collectSkills(ctx, scope, cwd, onDrift) {
	const options = {};
	if (scope !== void 0) options.scope = scope;
	if (cwd !== void 0 && cwd !== "") options.cwd = cwd;
	try {
		const snapshot = await ctx.skills.snapshot(options);
		if (!Array.isArray(snapshot?.skills)) {
			onDrift?.("skills.snapshot.shape", "capability-toggle: skills.snapshot() returned no `skills` array (DSH skills surface may have changed); the skills tab will be empty.");
			return [];
		}
		return snapshot.skills.map((skill) => ({
			id: skillId(skill.name),
			name: skill.name,
			description: skill.description,
			kind: "skill"
		})).sort(byName);
	} catch (error) {
		onDrift?.("skills.snapshot.error", `capability-toggle: skills.snapshot() failed (${error instanceof Error ? error.message : String(error)}); the skills tab will be empty.`);
		return [];
	}
}
/**
* Tool rows split into MCP server groups and plain tools. The `skill` tool
* itself is excluded — skills are switched on the skills tab, and denying the
* loader tool would be a coarser, confusing duplicate.
*/
function collectTools(ctx, scope, onDrift, knownServers) {
	const mcpMembers = /* @__PURE__ */ new Map();
	const plain = [];
	let definitions;
	try {
		definitions = ctx.tools.getAll(scope);
	} catch (error) {
		onDrift?.("tools.getAll.error", `capability-toggle: tools.getAll() failed (${error instanceof Error ? error.message : String(error)}); the tools and MCP tabs will be empty.`);
		return {
			mcps: [],
			tools: []
		};
	}
	if (definitions == null || typeof definitions[Symbol.iterator] !== "function") {
		onDrift?.("tools.getAll.shape", "capability-toggle: tools.getAll() is not iterable (DSH tools surface may have changed); the tools and MCP tabs will be empty.");
		return {
			mcps: [],
			tools: []
		};
	}
	for (const schema of definitions) {
		if (typeof schema?.name !== "string") {
			onDrift?.("tools.getAll.name", "capability-toggle: a tool schema had no string `name` (DSH tool-schema shape may have changed); that entry is skipped.");
			continue;
		}
		if (schema.name === SKILL_TOOL_NAME) continue;
		const server = mcpServerOf(schema.name, knownServers);
		if (server !== void 0) {
			const list = mcpMembers.get(server) ?? [];
			list.push({
				name: schema.name,
				description: schema.description ?? ""
			});
			mcpMembers.set(server, list);
			continue;
		}
		plain.push({
			id: toolId(schema.name),
			name: schema.name,
			description: schema.description ?? "",
			kind: "tool"
		});
	}
	const mcps = [...mcpMembers.entries()].map(([server, members]) => ({
		id: mcpId(server),
		name: server,
		description: `MCP server "${server}" — ${members.length} tool(s)`,
		kind: "mcp",
		memberTools: members.slice().sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
	})).sort(byName);
	plain.sort(byName);
	return {
		mcps,
		tools: plain
	};
}
/** Sort descriptors by display name using code-point order. */
function byName(a, b) {
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
function disabledInventoryIds(overrides, descriptors) {
	const disabled = new Set(disabledIds(overrides, descriptors.map((d) => d.id)));
	for (const map of [
		overrides.session,
		overrides.project,
		overrides.global
	]) for (const id of Object.keys(map)) if ((id.startsWith("tool:") && id.length > 5 || id.startsWith("prompt:") && id.length > 7 || MCP_GROUP_ID.test(id)) && isDisabled(overrides, id)) disabled.add(id);
	return disabled;
}
/**
* Map every disabled switch id to the concrete tool names it denies, for one
* inventory. A `tool:<name>` denies that tool; an `mcp:<server>` denies all its
* member tool names; a `skill:<name>` denies nothing here (skills are enforced
* by scoped shadow, not tool restriction).
* @param descriptors - the inventory.
* @param disabledIds - the switch ids resolved to disabled.
* @returns the concrete tool names to deny through `ctx.tools.restrict`.
*/
function deniedToolNames(descriptors, disabledIds) {
	const denied = /* @__PURE__ */ new Set();
	for (const d of descriptors) {
		if (!disabledIds.has(d.id)) continue;
		if (d.kind === "tool") denied.add(d.name);
		else if (d.kind === "mcp" && d.memberTools !== void 0) for (const m of d.memberTools) denied.add(m.name);
	}
	for (const id of disabledIds) if (id.startsWith("tool:") && id.length > 5) denied.add(id.slice(5));
	return [...denied].filter((name) => name !== RUN_CODE_NAME);
}
/**
* The disabled skill names from an inventory, for scoped shadowing.
* @param descriptors - the inventory.
* @param disabledIds - the switch ids resolved to disabled.
* @returns the skill names to shadow with a non-model-invocable stub.
*/
function disabledSkillNames(descriptors, disabledIds) {
	const names = [];
	for (const d of descriptors) if (d.kind === "skill" && disabledIds.has(d.id)) names.push(d.name);
	return names;
}
/**
* Map every disabled PLAIN tool to the name of its usage-guidance prompt
* section, so the section can be shadowed away when the tool is off. By
* convention each tool contributes one `systemPrompt.section` named
* `tool:<toolName>` (e.g. `tool:bash`, `tool:web_search`) — the same string as
* our `tool:<name>` switch id, which is exactly why the switch id doubles as
* the section name here.
*
* Only plain tools qualify:
*   - `skill` rows use the skill-shadow seam and have no such section.
*   - `mcp` group rows shadow their instructions section through
*     {@link disabledMcpInstructionSections} instead — their member tools'
*     guidance sections (if any) are named after the members, not the group.
*
* Shadowing a section is best-effort cosmetics (it saves prompt tokens and
* removes stale guidance for an already-denied tool); a tool that ships no
* such section simply has its empty shadow render to nothing, which is inert.
* @param disabledIds - the switch ids resolved to disabled.
* @returns the `tool:<name>` guidance section names to shadow with empty text.
*/
function disabledToolGuidanceSections(disabledIds) {
	const names = /* @__PURE__ */ new Set();
	for (const id of disabledIds) if (id.startsWith("tool:") && id.length > 5) names.add(id);
	return [...names];
}
/**
* Map every disabled MCP server group to its instructions prompt section and,
* in DSH 0.3's on-demand tool loading mode, its tool catalog section.
* `dsh-mcp-client` registers each connected server's instruction snapshot (the
* `### MCP server: <name>` block the server itself supplies) as one
* `systemPrompt.section` named exactly `mcp:<serverName>` — the same string as
* our `mcp:<server>` switch id — so the id doubles as the section name, exactly
* like the plain-tool guidance case above. On-demand loading adds a
* `mcp:<serverName>:tools` section for the server's tool catalog.
*
* Without this shadow a switched-off server's instructions stay in the model's
* prompt and keep issuing directives (e.g. "make kb.recall your first tool
* call") for tools the deny already removed, which is prompt injection the
* user cannot switch off any other way.
*
* @param disabledIds - the switch ids resolved to disabled.
* @returns the `mcp:<server>` instruction and on-demand catalog section names
*   to shadow with empty text.
*/
function disabledMcpInstructionSections(disabledIds) {
	const names = /* @__PURE__ */ new Set();
	for (const id of disabledIds) {
		if (!MCP_GROUP_ID.test(id)) continue;
		names.add(id);
		names.add(`${id}:tools`);
	}
	return [...names];
}
//#endregion
//#region src/host/capability-gate.ts
const FAIL_CLOSED_REASON = "Blocked: the capability switch could not be resolved for this call, so it was denied (fail closed).";
function deny(id) {
	return {
		action: "deny",
		reason: `Blocked: capability-toggle has this capability (${id}) switched off.`
	};
}
function evaluateCapabilityGate(readLayered, exec) {
	try {
		const name = typeof exec?.name === "string" ? exec.name : void 0;
		const args = name === void 0 ? void 0 : exec?.arguments;
		if (name !== void 0 && name.startsWith("mcp__")) {
			const overrides = readLayered();
			for (const id of disabledInventoryIds(overrides, [])) if (id.startsWith("mcp:") && name.startsWith(`mcp__${id.slice(4)}__`)) return deny(id);
			return isDisabled(overrides, toolId(name)) ? deny(toolId(name)) : { action: "pass" };
		}
		const id = name !== void 0 ? attributeCall(name, args) : void 0;
		if (id === void 0) return { action: "pass" };
		const overrides = readLayered();
		if (isDisabled(overrides, id)) return deny(id);
		if (name !== void 0) {
			const own = toolId(name);
			if (own !== id && isDisabled(overrides, own)) return deny(own);
		}
		return { action: "pass" };
	} catch {
		return {
			action: "deny",
			reason: FAIL_CLOSED_REASON
		};
	}
}
function applyCapabilityGate(scopedCtx, readLayered) {
	return scopedCtx.on("tools/pre-execute", (exec, next) => {
		const decision = evaluateCapabilityGate(readLayered, exec);
		if (decision.action === "pass") return next();
		return Promise.resolve({
			kind: "deny",
			reason: decision.reason
		});
	}, { prepend: true });
}
//#endregion
//#region src/host/confirm.ts
/**
* The plugin-owned blocking confirmation channel.
*
* WHY THIS EXISTS (not the native `ask`/approval seam): a guard that returns
* `{ kind: 'ask' }` is routed by the tool runtime through `approval.request()`,
* whose `decide()` short-circuits to `'rejected'` the instant the session's
* effective approval policy is `'never'` (the `danger-full-access` permission
* preset) — BEFORE the `approval/request` waterfall is dispatched, so the
* browser answerer is never consulted and NO prompt is shown. So this module
* registers the confirmation itself, outside the approval policy.
*
* @module dsh-capability-toggle-plugin/host/confirm
*/
/**
* Build the human detail for one guarded call.
*
* A shell command is returned VERBATIM: truncating it would hide a dangerous
* suffix (a long heredoc whose final line is `rm -rf /`) from the user who is
* being asked to approve that exact command. Non-shell arguments are bounded,
* because a `write` call carries a whole file body that no card can show.
*/
function buildConfirmDetail(toolName, args) {
	if (SHELL_TOOLS.has(toolName) && typeof args["command"] === "string") return args["command"];
	let json;
	try {
		json = JSON.stringify(args) ?? "";
	} catch {
		json = String(args);
	}
	return bound(json);
}
/** Upper bound on pushed non-shell detail, so a huge arg cannot bloat SSE. */
const DETAIL_LIMIT = 8e3;
function bound(text) {
	return text.length <= DETAIL_LIMIT ? text : `${text.slice(0, DETAIL_LIMIT)}…`;
}
/**
* Registry of live confirmations and their browser channels, keyed by session.
* One instance per Host activation, shared by every agent binding and the HTTP
* routes.
*/
var ConfirmationCenter = class {
	channels = /* @__PURE__ */ new Map();
	pending = /* @__PURE__ */ new Map();
	disposers = /* @__PURE__ */ new WeakMap();
	disposed = false;
	hasChannel(session) {
		const set = this.channels.get(session);
		return set !== void 0 && set.size > 0;
	}
	subscribe(session, sink) {
		if (this.disposed) {
			sink.end();
			return () => {};
		}
		let set = this.channels.get(session);
		if (set === void 0) {
			set = /* @__PURE__ */ new Set();
			this.channels.set(session, set);
		}
		set.add(sink);
		this.push(sink, { snapshot: this.pendingFor(session) });
		for (const entry of this.pending.get(session)?.values() ?? []) this.push(sink, confirmEvent(entry));
		let done = false;
		const dispose = () => {
			if (done) return;
			done = true;
			this.disposers.delete(sink);
			const cur = this.channels.get(session);
			if (cur !== void 0) {
				cur.delete(sink);
				if (cur.size === 0) this.channels.delete(session);
			}
			try {
				sink.end();
			} catch {}
		};
		this.disposers.set(sink, dispose);
		return dispose;
	}
	/**
	* Register a blocking confirmation for a session. Resolves when a browser
	* answers, the caller's signal aborts, or the center is disposed; `cancelled`
	* covers both abort and dispose.
	*/
	request(session, payload, signal) {
		if (signal?.aborted || this.disposed) return Promise.resolve("cancelled");
		return new Promise((resolve) => {
			const id = randomUUID();
			let settled = false;
			const settle = (outcome) => {
				if (settled) return;
				settled = true;
				const map = this.pending.get(session);
				if (map !== void 0) {
					map.delete(id);
					if (map.size === 0) this.pending.delete(session);
				}
				if (signal !== void 0 && onAbort !== void 0) signal.removeEventListener("abort", onAbort);
				this.broadcast(session, {
					id,
					resolved: true
				});
				resolve(outcome);
			};
			const onAbort = signal === void 0 ? void 0 : () => {
				settle("cancelled");
			};
			const entry = {
				id,
				payload,
				settle
			};
			let map = this.pending.get(session);
			if (map === void 0) {
				map = /* @__PURE__ */ new Map();
				this.pending.set(session, map);
			}
			map.set(id, entry);
			if (signal !== void 0 && onAbort !== void 0) signal.addEventListener("abort", onAbort, { once: true });
			this.broadcast(session, confirmEvent(entry));
		});
	}
	/** Answer one pending confirmation (first-wins); false if it never existed or already settled. */
	respond(session, id, decision) {
		const entry = this.pending.get(session)?.get(id);
		if (entry === void 0) return false;
		entry.settle(decision);
		return true;
	}
	pendingFor(session) {
		return [...this.pending.get(session)?.values() ?? []].map((e) => ({
			id: e.id,
			...e.payload
		}));
	}
	get isDisposed() {
		return this.disposed;
	}
	/** Cancel every pending confirmation and end every sink; called on plugin unload. */
	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		for (const map of this.pending.values()) for (const entry of map.values()) entry.settle("cancelled");
		this.pending.clear();
		for (const set of this.channels.values()) for (const sink of set) try {
			sink.end();
		} catch {}
		this.channels.clear();
	}
	broadcast(session, event) {
		for (const sink of this.channels.get(session) ?? []) this.push(sink, event);
	}
	push(sink, event) {
		try {
			if (!sink.write(`data: ${JSON.stringify(event)}\n\n`)) return;
		} catch {
			this.drop(sink);
		}
	}
	drop(sink) {
		const dispose = this.disposers.get(sink);
		if (dispose !== void 0) dispose();
	}
};
function confirmEvent(entry) {
	return {
		id: entry.id,
		...entry.payload
	};
}
/**
* Build the {@link GuardConfirmer} one agent binding hands to `applyGuards`.
*
* Returning `null` (no browser subscribed) means "fall back to the preset's
* legacy decision" rather than blocking a headless turn forever. `deny` and
* `cancelled` both map to `deny` so a cancellation can never read as consent,
* and an already-disposed/aborted call denies outright instead of downgrading
* to the legacy `ask` fallback — that downgrade would let a `never`-policy
* session's blocked call slip through.
*/
function makeGuardConfirmer(center, session) {
	const sessions = () => typeof session === "string" ? [session] : session();
	return async (req) => {
		if (center.isDisposed || req.signal.aborted) return "deny";
		const channel = [...sessions()].reverse().find((id) => center.hasChannel(id));
		if (channel === void 0) return null;
		return await center.request(channel, {
			guardId: req.hit.id,
			guardAction: req.hit.decision.kind,
			reason: req.hit.decision.reason ?? "",
			toolName: req.toolName,
			detail: buildConfirmDetail(req.toolName, req.args)
		}, req.signal) === "allow" ? "allow" : "deny";
	};
}
//#endregion
//#region src/host/stats.ts
function applyCallStats(scopedCtx, onCall, readKnownServers) {
	return scopedCtx.on("tools/result", (exec) => {
		let id;
		try {
			id = typeof exec?.name === "string" ? attributeCall(exec.name, exec.arguments, readKnownServers?.()) : void 0;
		} catch {
			return;
		}
		if (id === void 0) return;
		try {
			onCall(id);
		} catch {
			return;
		}
	});
}
//#endregion
//#region src/host/self-check.ts
const SCOPE_IDENTITY_DRIFT_KEY = "scope.identity";
function scopeIdentityDrift(scopeKey) {
	if (scopeKey !== void 0) return null;
	return "capability-toggle: this agent carries no dsh-scope tag, so per-agent enforcement is inoperative and the panel can only list globally registered capabilities (the skills tab collapses to global skills while tools, MCP groups and guards still look correct). dsh-agent-loop mints a scope for every agent, so a missing tag means the read went through a SECOND copy of @deepseek-ai/dsh-scope: scope identity is a module-private Symbol plus private WeakMaps, which a duplicate copy cannot read. Make the framework packages resolve to the host's copy — declare every @deepseek-ai/* package as a peerDependency and keep a second copy out of this plugin's own node_modules.";
}
/**
* The framework contract this plugin depends on, in one place. Kept as data (not
* scattered string literals) so the banner, the audit trail, and a future
* compatibility test all read the SAME source of truth. Update this when a seam
* moves — the banner then advertises the new assumption automatically.
*/
const FRAMEWORK_CONTRACT = {
	/** Services whose absence makes the whole plugin fail to activate (via `inject`). */
	requiredServices: [
		"agents",
		"configEditor",
		"tools",
		"skills",
		"systemPrompt",
		"webServer"
	],
	/** Services probed non-strictly; absence degrades one family, not the plugin. */
	optionalServices: ["approval"],
	/**
	* The enforcement events a scoped listener claims. A rename here turns a guard
	* or the approval lock into dead code with no runtime error — the single most
	* important line to check after a DSH upgrade.
	*/
	enforcementEvents: ["tools/pre-execute", "approval/request"],
	/**
	* The agent-lifecycle events this plugin tracks. `agent/created` mints a
	* binding; `agent/disposed` drops it (and its scope fiber + hit tally). The
	* disposed event is load-bearing for MEMORY: it is the only path that removes
	* a binding from the live map, so a rename/miss upstream would strand one
	* binding per agent that ever started — a slow leak with no runtime error.
	*/
	lifecycleEvents: ["agent/created", "agent/disposed"],
	/** The `Execution` field the pre-execute waterfall routes scope by. */
	scopeRoutingKey: "exec.agent",
	/** The MCP public-tool name grammar the inventory groups servers by. */
	mcpNameGrammar: "mcp__<server>__<tool>",
	/** The Loader entry holding the three-level override document. */
	configEntry: "dsh-capability-toggle-plugin"
};
/**
* Log one activation banner naming the framework assumptions enforcement rests
* on. This is the anchor an operator greps when a guard or lock "stopped
* working" after an upgrade: if a listed event or routing key was renamed
* upstream, the seam fails silently, and this line is the record of what the
* running build assumed. Logged at `info` once per activation.
* @param ctx - the Host context, for its logger.
*/
function emitContractBanner(ctx) {
	const c = FRAMEWORK_CONTRACT;
	ctx.logger.info(`active — enforcement binds events [${c.enforcementEvents.join(", ")}] scoped by "${c.scopeRoutingKey}", groups MCP tools by "${c.mcpNameGrammar}", tracks agent lifecycle via [${c.lifecycleEvents.join(", ")}]. If a DSH upgrade renames an enforcement event, the affected guard/lock stops matching WITHOUT error (fail-open); if it renames "agent/disposed", per-agent bindings stop being reclaimed (slow memory leak). Grep this line when auditing an upgrade.`);
}
/**
* Verify each required service actually resolves. `inject` already gates
* activation on these, so a miss here means the inject contract itself changed
* (a required service was renamed/removed upstream) — an `error`-level signal,
* not a mere warning, because enforcement is then partially inoperative.
* @param ctx - the Host context.
* @returns the names that failed to resolve (empty when all present).
*/
function checkRequiredServices(ctx) {
	const missing = FRAMEWORK_CONTRACT.requiredServices.filter((name) => ctx.get(name, false) === void 0);
	if (missing.length > 0) ctx.logger.error(`required service(s) unexpectedly absent despite inject: [${missing.join(", ")}]. A DSH upgrade may have renamed or removed them; enforcement is degraded.`);
	return missing;
}
/**
* Build a warn-once sink: the first message per key logs at `warn`, repeats are
* dropped. Drift (a surface returning an unexpected shape) persists across every
* reconcile, so an un-deduped warn would flood the log; the key lets one alarm
* stand for a whole class of repeated drift.
* @param ctx - the Host context, for its logger.
* @returns a `(key, message)` sink that logs each distinct key once.
*/
function makeWarnOnce(ctx) {
	const seen = /* @__PURE__ */ new Set();
	return (key, message) => {
		if (seen.has(key)) return;
		seen.add(key);
		ctx.logger.warn(message);
	};
}
//#endregion
//#region src/host/agent-binding.ts
/**
* Order for our empty guidance-shadow sections. Any finite number works: an
* empty section is dropped at render regardless of order, and the shadow wins
* its name in the scope-chain merge by scope, not by order. Kept in the tool
* guidance band (100–199) for tidiness when inspecting an assembly.
*/
const GUIDANCE_SHADOW_ORDER = 150;
/** Resolve the project key (absolute cwd) an agent's project level binds to. */
function projectKeyOf(agent) {
	return agent.session.header.cwd ?? "";
}
/** Human label for the level a shadowed skill's stub attributes itself to. */
function scopeLabel(projectKey) {
	return projectKey === "" ? "session" : "session/project/global scope";
}
/**
* One live agent's enforcement binding. Holds the agent identity plus the
* disposers of the current application generation, and re-derives them on
* demand. Not reused across agents.
*/
var AgentBinding = class {
	store;
	agent;
	center;
	onDrift;
	parentOf;
	scopeKey;
	/**
	* A context that inherits THIS plugin's `skills`/`tools` inject but carries
	* the agent's scope tag. Both seams read the caller's scope via
	* `scopeOf(this.ctx)` AND are gated by Cordis's per-fiber inject guard, so
	* `agent.ctx` cannot be used directly: its fiber does not inject `skills`, so
	* `agent.ctx.skills` throws "cannot get property skills without inject". This
	* scoped context passes the guard (host inject) while landing restrict() /
	* register() in the agent's own layer (agent scope tag).
	*/
	scope;
	scopedCtx;
	projectKey;
	sessionKey;
	/** Disposers for the current application generation. */
	disposers = [];
	/** Monotonic generation, so a slow reconcile cannot overwrite a newer one. */
	generation = 0;
	/**
	* The last PRISTINE inventory — captured inside reconcile's dispose window,
	* before our own enforcement is re-applied. Serving the UI from this cache is
	* mandatory: `tools.getAll(scope)` returns only the VISIBLE set (a denied
	* tool vanishes) and `skills.snapshot(scope)` returns the SHADOW's stub
	* description, so a live read while enforcement is applied would drop
	* toggled-off tools from the panel (making them impossible to re-enable) and
	* mislabel toggled-off skills. `null` until the first reconcile.
	*/
	lastInventory = null;
	/**
	* Per-guard hit counters for THIS agent, keyed by `guard:<name>` id. A guard
	* listener increments the count each time it denies/asks a call. This is
	* RUNTIME state, not persisted: it lives on the binding for the agent's
	* lifetime and is deliberately NOT cleared by `dispose()` (a reconcile that
	* reinstalls the listeners must not reset a running tally), only dropped when
	* the agent goes away with the binding. The projection reads it so the panel
	* can show "blocked N calls" per guard row.
	*/
	guardHits = /* @__PURE__ */ new Map();
	callHits = /* @__PURE__ */ new Map();
	knownMcpServers = [];
	/**
	* @param store - the shared override store.
	* @param hostCtx - this plugin's context (injects `skills` and `tools`).
	* @param agent - the live agent this binding enforces.
	* @param center - the shared blocking-confirmation registry (optional, so a
	*   binding without one keeps the legacy deny/ask behavior).
	* @param onDrift - optional warn-once sink for unexpected framework shapes
	*   seen while reading this agent's inventory (threaded to `collectInventory`).
	*/
	constructor(store, hostCtx, agent, parentOf, center, onDrift) {
		this.store = store;
		this.agent = agent;
		this.center = center;
		this.onDrift = onDrift;
		this.parentOf = parentOf;
		this.scopeKey = scopeOf(agent.ctx);
		this.projectKey = projectKeyOf(agent);
		this.sessionKey = agent.session.id;
		const scopeDrift = scopeIdentityDrift(this.scopeKey);
		if (scopeDrift !== null) onDrift?.(SCOPE_IDENTITY_DRIFT_KEY, scopeDrift);
		this.scope = this.scopeKey === void 0 ? void 0 : createScope(hostCtx, this.scopeKey);
		this.scopedCtx = this.scope?.ctx ?? hostCtx;
	}
	/**
	* The UI's inventory: the last pristine snapshot captured by reconcile. It
	* reflects the FULL capability set (nothing our own enforcement hid), which
	* is what the panel must render so a toggled-off tool stays listed and can be
	* turned back on. Triggers a reconcile when never yet populated.
	*/
	async inventory() {
		if (this.lastInventory === null) await this.reconcile();
		return this.lastInventory ?? [];
	}
	/**
	* The last pristine inventory this binding captured, WITHOUT triggering a
	* reconcile — `null` when it has never reconciled. The registry reads it at
	* dispose time to seed its cross-lifetime fallback cache, so a panel reopened
	* after the agent goes idle can still render the persisted stances against a
	* known capability set (see ControllerRegistry.fallbackProjection). A plain
	* synchronous getter because dispose must not await a fresh scope read after
	* the agent's scope has begun tearing down.
	*/
	get knownInventory() {
		return this.lastInventory;
	}
	owns(agent) {
		return this.agent === agent;
	}
	/**
	* Read the agent's PRISTINE inventory — the full set with our own
	* enforcement lifted. Only valid to call while `this.disposers` is empty
	* (inside reconcile's dispose window); otherwise `tools.getAll` omits denied
	* tools and `skills.snapshot` returns shadow stubs.
	*/
	async pristineInventory() {
		return collectInventorySnapshot(this.scopedCtx, this.scopeKey, this.agent.session.header.cwd, this.onDrift);
	}
	sessionChain() {
		return sessionChain(this.parentOf, this.sessionKey);
	}
	/**
	* The set of switch ids resolved to disabled for this agent, over an
	* already-collected inventory.
	* @param descriptors - this agent's inventory.
	* @returns the disabled switch ids.
	*/
	disabledSet(descriptors) {
		return disabledInventoryIds(this.store.layeredChain(this.projectKey, this.sessionChain()), descriptors);
	}
	/**
	* Dispose the current application and install a fresh one from the current
	* inventory and overrides. Latest-wins: a reconcile started later always
	* ends up as the installed generation.
	*/
	async reconcile() {
		const gen = ++this.generation;
		this.dispose();
		this.installGuards();
		this.installCallStats();
		this.installCapabilityGate();
		const { descriptors, mcpServers } = await this.pristineInventory();
		if (gen !== this.generation) return;
		this.lastInventory = descriptors;
		this.knownMcpServers = mcpServers;
		const disabled = this.disabledSet(descriptors);
		const deny = deniedToolNames(descriptors, disabled);
		if (deny.length > 0) this.disposers.push(this.scopedCtx.tools.restrict({ deny }));
		for (const name of disabledSkillNames(descriptors, disabled)) this.disposers.push(this.scopedCtx.skills.register({
			name,
			description: `Disabled by capability-toggle for this ${scopeLabel(this.projectKey)}.`,
			source: "runtime",
			content: "",
			invocation: {
				modelInvocable: false,
				userInvocable: false
			}
		}));
		if (this.scopeKey !== void 0) {
			for (const sectionName of [...disabledToolGuidanceSections(disabled), ...disabledMcpInstructionSections(disabled)]) {
				const dispose = attemptShadow(() => this.scopedCtx.systemPrompt.section({
					name: sectionName,
					order: GUIDANCE_SHADOW_ORDER,
					text: ""
				}), this.onDrift, `prompt section "${sectionName}"`);
				if (dispose !== void 0) this.disposers.push(dispose);
			}
			for (const dispose of applyPromptGates(this.scopedCtx, descriptors, disabled, this.onDrift)) this.disposers.push(dispose);
			for (const dispose of applyApprovalGate(this.scopedCtx, disabled)) this.disposers.push(dispose);
		}
	}
	/**
	* Install the guard-preset enforcement listener for this agent, synchronously.
	* Called at the head of reconcile (right after dispose, before any await) so a
	* safety guard has NO fail-open window: see the call site in {@link reconcile}.
	*
	* A guard's active set is `GUARD_IDS` intersected with the synchronous store
	* read — it never needs the pristine inventory the default-on seams await for,
	* so this stays await-free. Scope-only for the same reason as the approval
	* lock: the `tools/pre-execute` scope routing key is `exec.agent`, so a
	* scopeless listener would gate every agent; a scopeless binding installs no
	* guard. A single prepended listener runs the pure matcher and counts each hit
	* on the reconcile-surviving `guardHits` tally.
	*/
	installGuards() {
		if (this.scopeKey === void 0) return;
		const overrides = this.store.layeredChain(this.projectKey, this.sessionChain());
		const activeGuards = new Set(GUARD_IDS.filter((id) => isGuardActive(overrides, id)));
		const confirmer = this.center === void 0 ? void 0 : makeGuardConfirmer(this.center, () => this.sessionChain());
		for (const dispose of applyGuards(this.scopedCtx, activeGuards, (id) => {
			this.guardHits.set(id, (this.guardHits.get(id) ?? 0) + 1);
		}, confirmer)) this.disposers.push(dispose);
	}
	installCallStats() {
		if (this.scopeKey === void 0) return;
		this.disposers.push(applyCallStats(this.scopedCtx, (id) => {
			this.callHits.set(id, (this.callHits.get(id) ?? 0) + 1);
		}, () => this.knownMcpServers));
	}
	installCapabilityGate() {
		if (this.scopeKey === void 0) return;
		this.disposers.push(applyCapabilityGate(this.scopedCtx, () => this.store.layeredChain(this.projectKey, this.sessionChain())));
	}
	/**
	* Build the UI projection for this agent: every capability with its per-level
	* stored stance and resolved disabled flag.
	* @param descriptors - this agent's inventory.
	* @returns the projection the composer panel renders.
	*/
	projection(descriptors) {
		return buildProjection(descriptors, this.store.layeredChain(this.projectKey, this.sessionChain()), this.projectKey, this.guardHits, this.callHits);
	}
	/** The last pristine inventory this binding captured, or null before its first
	* reconcile. Exposed so the registry can retain it as a cross-lifetime cache:
	* a later read after the agent is disposed still has a capability set to
	* project the persisted overrides against. */
	cachedInventory() {
		return this.lastInventory;
	}
	/** Dispose the current application generation's registrations. */
	dispose() {
		const current = this.disposers;
		this.disposers = [];
		for (const d of current) try {
			d();
		} catch {}
	}
	/**
	* Full teardown when the agent goes away: drop the current registrations and
	* dispose the minted scope fiber. The agent's own scope teardown also unwinds
	* anything registered through it, so this is idempotent with that path.
	*/
	destroy() {
		this.generation += 1;
		this.dispose();
		this.scope?.dispose();
	}
};
//#endregion
//#region src/host/controller.ts
/**
* Registry of live agent bindings. One per Host activation; agents come and go
* through `agent/created` and `agent/disposed`.
*/
var ControllerRegistry = class {
	store;
	hostCtx;
	center;
	onDrift;
	bindings = /* @__PURE__ */ new Map();
	/**
	* Last-known inventory per session id, surviving the live binding's disposal.
	* Bounded by distinct session ids seen this Host activation (a few per user
	* session); entries are overwritten on each dispose and never grow per turn.
	* Read only by the no-live-agent fallback read.
	*/
	lastKnown = /* @__PURE__ */ new Map();
	parentOf = /* @__PURE__ */ new Map();
	/**
	* @param store - the shared override store.
	* @param hostCtx - this plugin's context, whose `skills`/`tools` inject each
	*   binding borrows through a scope minted onto the agent's scope key.
	* @param center - the shared blocking-confirmation registry (optional).
	* @param onDrift - optional warn-once sink handed to every binding's inventory
	*   read, so an unexpected framework shape alarms once instead of silently
	*   yielding an empty capability list.
	*/
	constructor(store, hostCtx, center, onDrift) {
		this.store = store;
		this.hostCtx = hostCtx;
		this.center = center;
		this.onDrift = onDrift;
	}
	/**
	* Track a newly started agent and apply the current decision to it.
	* @param agent - the agent that just started its session.
	* @returns the created binding.
	*/
	async add(agent) {
		const { origin, parentSession } = agent.session.header;
		if (origin === "subagent" && parentSession !== void 0) this.parentOf.set(agent.session.id, parentSession);
		const binding = new AgentBinding(this.store, this.hostCtx, agent, this.parentOf, this.center, this.onDrift);
		this.bindings.get(agent.session.id)?.destroy();
		this.bindings.set(agent.session.id, binding);
		await binding.reconcile();
		return binding;
	}
	/**
	* Stop tracking an agent and drop its application (and its minted scope).
	* @param agent - the disposed agent.
	*/
	remove(agent) {
		const sessionId = agent.session.id;
		const binding = this.bindings.get(sessionId);
		if (binding === void 0) return;
		if (!binding.owns(agent)) return;
		const inventory = binding.knownInventory;
		if (inventory !== null) this.lastKnown.set(sessionId, {
			inventory,
			projectKey: binding.projectKey
		});
		binding.destroy();
		this.bindings.delete(sessionId);
	}
	/**
	* Look up one live agent's binding.
	* @param sessionId - the session id.
	* @returns the binding, or undefined when the agent is not tracked.
	*/
	get(sessionId) {
		return this.bindings.get(sessionId);
	}
	/**
	* Build a projection for a session that has NO live binding, from its
	* last-known inventory resolved against the CURRENT store. This is what lets
	* the panel show persisted stances after the agent goes idle (an agent's
	* `agent/disposed` drops the live binding every turn). Returns undefined only
	* when this session was never seen live this activation — the caller then
	* answers "no agent" rather than a misleading empty panel. Guard hit tallies
	* are per-agent runtime state that does not survive disposal, so guard rows
	* report zero hits here (their on/off effect is still resolved correctly).
	* @param sessionId - the session id.
	* @returns the fallback projection, or undefined when nothing is cached.
	*/
	fallbackProjection(sessionId) {
		const snapshot = this.lastKnown.get(sessionId);
		if (snapshot === void 0) return void 0;
		const overrides = this.store.layeredChain(snapshot.projectKey, sessionChain(this.parentOf, sessionId));
		return buildProjection(snapshot.inventory, overrides, snapshot.projectKey);
	}
	/**
	* The project root a disposed session's project level binds to, from its
	* last-known snapshot. Lets an idle-time (no live binding) project-level
	* write resolve its selector key without a live agent. Returns undefined when
	* this session was never seen live this activation, in which case a
	* project-level write cannot be placed (the caller answers 409/404).
	* @param sessionId - the session id.
	* @returns the cached project key, or undefined when nothing is cached.
	*/
	lastKnownProjectKey(sessionId) {
		return this.lastKnown.get(sessionId)?.projectKey;
	}
	disposeAll() {
		for (const binding of this.bindings.values()) binding.destroy();
		this.bindings.clear();
	}
	/** Re-apply the current decision to every tracked agent (store changed). */
	async reconcileAll() {
		await Promise.all([...this.bindings.values()].map((b) => b.reconcile()));
	}
};
//#endregion
//#region src/host/config.ts
/**
* Loader-config schema and stored-document shape for
* dsh-capability-toggle-plugin.
*
* All three override levels live in ONE Loader configuration entry rather than
* a session-log event. This is deliberate: `Session.append()` exposes no way to
* mark a non-surface event `ignorable`, and the persistence read path
* (`assertEventsSupported`) refuses to reconstruct any log carrying an event
* type outside the harness's generated `KNOWN_SESSION_EVENT_TYPES` set — an
* out-of-repo plugin event can never be in that set, so a custom
* `capability/toggle` session event would brick the session on reload. The
* Loader configuration persists across restarts too, so the session level (keyed
* by session id) keeps its survives-reload guarantee without that risk.
*
* Model-visible ⟺ logged still holds: this state never becomes model text on
* its own. Its only model effect — a capability disappearing from the tool
* schema set or the `<available_skills>` catalog — is emitted and logged by
* their owners (the `request/header` snapshot and tool-skill's catalog
* message), which replay recomputes.
*
* @module dsh-capability-toggle-plugin/host/config
*/
/** One capability's stored stance: only the explicit `on`/`off` are persisted. */
const StanceSchema = z.union(["on", "off"]);
/** One level's stored override map (capability id to explicit stance). */
const OverrideMapSchema = z.dict(StanceSchema);
const StoredDocumentSchema = z.object({
	global: OverrideMapSchema.default({}).volatile(),
	projects: z.dict(OverrideMapSchema).default({}).volatile(),
	sessions: z.dict(OverrideMapSchema).default({}).volatile(),
	legacyMigrationCompleted: z.boolean().default(false).volatile()
});
//#endregion
//#region src/host/http.ts
/** URL path prefix this plugin claims on the web server. */
const ROUTE_PREFIX = "/api/plugin/capability-toggle";
/**
* Install the HTTP routes. Returns the composed disposer.
* @param ctx - the Host context (must inject `webServer`).
* @param store - the shared override store.
* @param registry - the live-agent controller registry.
* @returns a disposer that unregisters every route.
*/
function installHttp(ctx, store, registry, center) {
	const liveStreams = /* @__PURE__ */ new Set();
	const disposeState = ctx.webServer.register({
		kind: "exact",
		path: `${ROUTE_PREFIX}/state`,
		auth: "required",
		handler: (req, res) => guard(ctx, res, () => handleMethod(req, res, "GET", () => handleState(req, res, registry)))
	});
	const disposeSet = ctx.webServer.register({
		kind: "exact",
		path: `${ROUTE_PREFIX}/set`,
		auth: "required",
		handler: (req, res) => guard(ctx, res, () => handleMethod(req, res, "POST", () => handleSet(req, res, store, registry)))
	});
	const disposeSetMany = ctx.webServer.register({
		kind: "exact",
		path: `${ROUTE_PREFIX}/set-many`,
		auth: "required",
		handler: (req, res) => guard(ctx, res, async () => handleMethod(req, res, "POST", () => handleSetMany(req, res, store, registry)))
	});
	const disposeConfirmStream = ctx.webServer.register({
		kind: "exact",
		path: `${ROUTE_PREFIX}/confirm/stream`,
		auth: "required",
		handler: (req, res) => guard(ctx, res, async () => {
			await handleMethod(req, res, "GET", async () => {
				let teardown;
				teardown = handleConfirmStream(req, res, center, () => {
					if (teardown !== void 0) liveStreams.delete(teardown);
				});
				if (teardown !== void 0) liveStreams.add(teardown);
			});
		})
	});
	const disposeConfirmRespond = ctx.webServer.register({
		kind: "exact",
		path: `${ROUTE_PREFIX}/confirm/respond`,
		auth: "required",
		handler: (req, res) => guard(ctx, res, async () => {
			await handleMethod(req, res, "POST", async () => {
				await handleConfirmRespond(req, res, center);
			});
		})
	});
	return () => {
		disposeConfirmRespond();
		disposeConfirmStream();
		for (const teardown of [...liveStreams]) teardown();
		liveStreams.clear();
		disposeSetMany();
		disposeSet();
		disposeState();
	};
}
/**
* Run a handler and never let it throw to the web server's fallback (which
* swallows the error into an empty 400 with no body). On any error, log it and
* answer 500 with the message — the panel treats a non-200 as unavailable, so
* surfacing the cause here is the only way to see it.
* @param ctx - the Host context, for logging.
* @param res - the response to complete on failure.
* @param run - the wrapped handler.
*/
async function guard(ctx, res, run) {
	try {
		await run();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.logger.warn(`capability-toggle route failed: ${message}`);
		if (!res.headersSent) sendJson(res, 500, { error: message });
		else res.end();
	}
}
async function handleMethod(req, res, expected, run) {
	if (req.method !== expected) {
		res.writeHead(405, { allow: expected });
		res.end();
		return;
	}
	await run();
}
/** Answer the projection read for one session's live agent. */
async function handleState(req, res, registry) {
	const session = new URL(req.url ?? "", "http://localhost").searchParams.get("session");
	if (session === null || session === "") {
		sendJson(res, 400, { error: "missing session parameter" });
		return;
	}
	const binding = registry.get(session);
	if (binding === void 0) {
		const fallback = registry.fallbackProjection(session);
		if (fallback === void 0) {
			sendJson(res, 404, { error: "no live agent for session" });
			return;
		}
		sendJson(res, 200, { projection: fallback });
		return;
	}
	const descriptors = await binding.inventory();
	sendJson(res, 200, { projection: binding.projection(descriptors) });
}
/** Apply one stance write, then return the refreshed projection. */
async function handleSet(req, res, store, registry) {
	if (!isJsonContentType(req)) {
		sendJson(res, 415, { error: "content-type must be application/json" });
		return;
	}
	let body;
	try {
		body = parseSetBody(await readBody(req));
	} catch (error) {
		sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid body" });
		return;
	}
	const resolved = resolveWriteTarget(body.session, body.level, registry);
	if (resolved === null) {
		sendJson(res, 409, { error: "this session has no project root; use session or global level" });
		return;
	}
	await store.set(resolved.selector, body.id, body.state);
	await respondWithProjection(res, body.session, resolved.binding, registry);
}
/** Apply the same stance to every listed id in one write, then return the refreshed projection. */
async function handleSetMany(req, res, store, registry) {
	if (!isJsonContentType(req)) {
		sendJson(res, 415, { error: "content-type must be application/json" });
		return;
	}
	let body;
	try {
		body = parseSetManyBody(await readBody(req));
	} catch (error) {
		sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid body" });
		return;
	}
	const resolved = resolveWriteTarget(body.session, body.level, registry);
	if (resolved === null) {
		sendJson(res, 409, { error: "this session has no project root; use session or global level" });
		return;
	}
	await store.setMany(resolved.selector, body.ids, body.state);
	await respondWithProjection(res, body.session, resolved.binding, registry);
}
/**
* Open one browser's SSE confirmation stream; the center writes `confirm`
* pushes into it for the subscription's lifetime. The 15s keep-alive comment
* frame keeps intermediaries from dropping an idle stream.
*/
function handleConfirmStream(req, res, center, onTeardown) {
	if (!isSameOrigin(req)) {
		sendJson(res, 403, { error: "cross-origin SSE is not allowed" });
		return;
	}
	const session = new URL(req.url ?? "", "http://localhost").searchParams.get("session");
	if (session === null || session === "") {
		sendJson(res, 400, { error: "missing session parameter" });
		return;
	}
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"connection": "keep-alive"
	});
	res.flushHeaders();
	let torn = false;
	let off = () => {};
	const keepAlive = setInterval(() => {
		try {
			if (!res.write(": keep-alive\n\n")) clearInterval(keepAlive);
		} catch {
			teardown();
		}
	}, 15e3);
	keepAlive.unref?.();
	const teardown = () => {
		if (torn) return;
		torn = true;
		clearInterval(keepAlive);
		off();
		req.removeListener("aborted", teardown);
		req.removeListener("error", teardown);
		res.removeListener("close", teardown);
		res.removeListener("error", teardown);
		res.removeListener("finish", teardown);
		if (!res.writableEnded) res.end();
		onTeardown?.();
	};
	off = center.subscribe(session, {
		write: (chunk) => res.write(chunk),
		end: () => teardown()
	});
	req.once("aborted", teardown);
	req.once("error", teardown);
	res.once("close", teardown);
	res.once("error", teardown);
	res.once("finish", teardown);
	return teardown;
}
async function handleConfirmRespond(req, res, center) {
	if (!isJsonContentType(req)) {
		sendJson(res, 415, { error: "content-type must be application/json" });
		return;
	}
	let body;
	try {
		body = parseRespondBody(await readBody(req));
	} catch (error) {
		sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid body" });
		return;
	}
	const settled = center.respond(body.session, body.id, body.decision);
	sendJson(res, settled ? 200 : 410, { settled });
}
/**
* Resolve one write's level selector against the session's live or last-known
* project key, shared by {@link handleSet} and {@link handleSetMany} so both
* apply the exact same project-availability rule.
* @param session - the session id the write addresses.
* @param level - the requested write level.
* @param registry - the live-agent controller registry.
* @returns the selector and the session's live binding (if any), or `null`
*   when a project-level write was requested with no resolvable project root.
*/
function resolveWriteTarget(session, level, registry) {
	const binding = registry.get(session);
	const projectKey = binding?.projectKey ?? registry.lastKnownProjectKey(session);
	if (level === "project" && (projectKey === void 0 || projectKey === "")) return null;
	return {
		selector: level === "global" ? { level: "global" } : level === "project" ? {
			level: "project",
			key: projectKey
		} : {
			level: "session",
			key: session
		},
		binding
	};
}
/**
* Answer a write with the refreshed projection, shared by {@link handleSet}
* and {@link handleSetMany} once the store write itself has completed.
* @param res - the response to complete.
* @param session - the session id the write addressed.
* @param binding - the session's live binding, or undefined when idle.
* @param registry - the live-agent controller registry.
*/
async function respondWithProjection(res, session, binding, registry) {
	if (binding !== void 0) {
		await binding.reconcile();
		const descriptors = await binding.inventory();
		sendJson(res, 200, { projection: binding.projection(descriptors) });
		return;
	}
	const fallback = registry.fallbackProjection(session);
	if (fallback === void 0) {
		sendJson(res, 404, { error: "no live agent for session" });
		return;
	}
	sendJson(res, 200, { projection: fallback });
}
/**
* Validate an unknown parsed body into a SetBody, throwing on any deviation.
* Exported (not a route-private helper) so its rejection/accept paths can be
* unit-tested without a live `IncomingMessage`/`ServerResponse` pair.
*/
function parseSetBody(raw) {
	if (raw === null || typeof raw !== "object") throw new Error("body must be an object");
	const b = raw;
	const session = b["session"];
	const level = b["level"];
	const id = b["id"];
	const state = b["state"];
	if (typeof session !== "string" || session === "") throw new Error("session must be a non-empty string");
	if (typeof level !== "string" || !WRITABLE_LEVELS.includes(level)) throw new Error("level must be one of session, project, global");
	if (typeof id !== "string" || id === "") throw new Error("id must be a non-empty string");
	if (state !== "on" && state !== "off" && state !== "inherit") throw new Error("state must be on, off, or inherit");
	return {
		session,
		level,
		id,
		state
	};
}
/**
* Validate an unknown parsed body into a SetManyBody, throwing on any
* deviation. Exported for the same unit-testability reason as
* {@link parseSetBody}.
*/
function parseSetManyBody(raw) {
	if (raw === null || typeof raw !== "object") throw new Error("body must be an object");
	const b = raw;
	const session = b["session"];
	const level = b["level"];
	const ids = b["ids"];
	const state = b["state"];
	if (typeof session !== "string" || session === "") throw new Error("session must be a non-empty string");
	if (typeof level !== "string" || !WRITABLE_LEVELS.includes(level)) throw new Error("level must be one of session, project, global");
	if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || id === "")) throw new Error("ids must be an array of non-empty strings");
	if (state !== "on" && state !== "off" && state !== "inherit") throw new Error("state must be on, off, or inherit");
	return {
		session,
		level,
		ids,
		state
	};
}
/**
* Validate an unknown parsed body into a RespondBody, throwing on any
* deviation. Exported for the same unit-testability reason as
* {@link parseSetBody}.
*/
function parseRespondBody(raw) {
	if (raw === null || typeof raw !== "object") throw new Error("body must be an object");
	const b = raw;
	const session = b["session"];
	const id = b["id"];
	const decision = b["decision"];
	if (typeof session !== "string" || session === "") throw new Error("session must be a non-empty string");
	if (typeof id !== "string" || id === "") throw new Error("id must be a non-empty string");
	if (decision !== "allow" && decision !== "deny") throw new Error("decision must be allow or deny");
	return {
		session,
		id,
		decision
	};
}
/** Read a request body as UTF-8 text, bounded to a sane size. */
async function readBody(req) {
	const chunks = [];
	let total = 0;
	const limit = 262144;
	for await (const chunk of req) {
		const buf = chunk;
		total += buf.length;
		if (total > limit) throw new Error("request body too large");
		chunks.push(buf);
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.trim() === "") return {};
	try {
		return JSON.parse(text);
	} catch {
		throw new Error("body is not valid JSON");
	}
}
/** Send a JSON response with the given status. */
function sendJson(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store"
	});
	res.end(text);
}
function isJsonContentType(req) {
	const header = req.headers["content-type"];
	if (typeof header !== "string") return false;
	return header.split(";", 1)[0].trim().toLowerCase() === "application/json";
}
/**
* Same-origin check for SSE. EventSource sends no Origin or Sec-Fetch-Site for
* a same-origin GET, so when they are absent the Host header (always sent) is
* what verifies the origin.
*/
function isSameOrigin(req) {
	const host = req.headers["host"];
	if (typeof host !== "string") return false;
	const origin = req.headers["origin"];
	const secFetchSite = req.headers["sec-fetch-site"];
	if (typeof secFetchSite === "string") {
		if (secFetchSite === "cross-site" || secFetchSite === "same-site") return false;
	}
	if (typeof origin === "string") try {
		const originUrl = new URL(origin);
		return originUrl.protocol === "http:" && originUrl.host === host;
	} catch {
		return false;
	}
	return true;
}
//#endregion
//#region src/index.ts
/** Cordis plugin name used by loader diagnostics. */
const name = "dsh-capability-toggle-plugin";
/**
* Required services. `configEditor` backs the durable state, `tools` and `skills`
* are the enforced seams, `systemPrompt` carries the tool-guidance section
* shadow that accompanies a disabled tool, `agents` is unused directly but its
* lifecycle events drive tracking, and `webServer` carries the browser panel
* channel.
*/
const inject = [
	"agents",
	"configEditor",
	"tools",
	"skills",
	"systemPrompt",
	"webServer"
];
/**
* Host plugin body. Every contribution is an effect, so plugin unload (or HMR
* hot-swap) tears down the routes and every per-agent application.
* @param ctx - the Host root context.
*/
const Config = StoredDocumentSchema;
function apply(ctx, config) {
	emitContractBanner(ctx);
	checkRequiredServices(ctx);
	const onDrift = makeWarnOnce(ctx);
	const legacy = readLegacyOverridesSyncResult();
	if (legacy.status === "invalid") ctx.logger.warn("capability-toggle could not read valid legacy overrides; continuing without legacy migration.");
	const store = new OverrideStore(ctx, config, legacy.status === "available" ? legacy.value : void 0);
	const center = new ConfirmationCenter();
	const registry = new ControllerRegistry(store, ctx, center, onDrift);
	ctx.effect(() => installHttp(ctx, store, registry, center), "capability-toggle: http routes");
	ctx.effect(() => () => registry.disposeAll(), "capability-toggle: bindings");
	ctx.effect(() => () => center.dispose(), "capability-toggle: confirmation center");
	const bindAgent = async (agent, source) => {
		try {
			await registry.add(agent);
		} catch (error) {
			ctx.logger.warn(`capability-toggle failed to bind ${source}: ${messageOf(error)}`);
		}
	};
	for (const agent of ctx.agents.list()) bindAgent(agent, "existing agent");
	store.migrateLegacy().catch((error) => {
		ctx.logger.warn(`capability-toggle failed to migrate legacy overrides: ${messageOf(error)}`);
	});
	ctx.on("agent/created", ({ agent }) => bindAgent(agent, "created agent"));
	ctx.on("loader/volatile-update", () => {
		registry.reconcileAll().catch((error) => {
			ctx.logger.warn(`capability-toggle failed to reconcile volatile override update: ${messageOf(error)}`);
		});
	});
	ctx.on("agent/disposed", ({ agent }) => {
		registry.remove(agent);
	});
}
/** Extract a log-safe message from an unknown error. */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
//#endregion
export { Config, apply, inject, name };
