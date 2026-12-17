/**
 * Capability inventory: enumerate the switchable skills, MCP server groups, and
 * plain tools visible to one agent scope, as the descriptor rows the UI lists
 * and the id universe the resolver evaluates against.
 *
 * Three kinds, three sources:
 *   - `skill`: `ctx.skills.snapshot({ scope })` — every model-invocable skill
 *     summary (name + routing description).
 *   - `mcp`:   tools named `mcp__<server>__<rawName>` (the mcp-client public
 *     name grammar), grouped by `<server>` into one switch per server; a group
 *     switch denies every member tool, shadows the server's `mcp:<server>`
 *     instructions section, and refuses shared resource calls naming it.
 *   - `tool`:  every other model-facing tool from `ctx.tools.getAll(scope)`.
 *
 * The switch id namespaces are disjoint: `skill:<name>`, `mcp:<server>`,
 * `tool:<name>`. This keeps one flat OverrideMap unambiguous across kinds.
 *
 * @module dsh-capability-toggle-plugin/host/inventory
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
// Bare type-only imports load the `ctx.tools` / `ctx.skills` service
// augmentations onto Context (declaration merging is a program-level side effect).
import type {} from '@deepseek-ai/dsh-tools'
import type { SkillSummary } from '@deepseek-ai/dsh-skill'

import type { CapabilityDescriptor, LayeredOverrides, McpMemberTool } from '../shared/types.ts'
import { disabledIds, isDisabled } from '../shared/resolve.ts'
import { collectPromptSurface } from './prompt.ts'
import { collectApprovalGate } from './approval.ts'
import { collectGuards } from './guards.ts'

/** Prefix marking an MCP public tool name; capture group 1 is the server. */
const MCP_NAME = /^mcp__([A-Za-z0-9_-]{1,32})__/
const MCP_GROUP_ID = /^mcp:[A-Za-z0-9_-]{1,32}$/

/**
 * The shared resource tools `dsh-mcp-resources` registers for every configured
 * server. Each takes the target server as its `server` argument, so a call
 * through one of them reaches that server — it must attribute to the server's
 * `mcp:<server>` switch, not to the shared tool row.
 */
const MCP_RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])

const SKILL_TOOL_NAME = 'skill'
const RUN_CODE_NAME = 'run_code'

/** Build the `skill:<name>` switch id. */
export function skillId(name: string): string {
  return `skill:${name}`
}

/** Build the `mcp:<server>` switch id. */
export function mcpId(server: string): string {
  return `mcp:${server}`
}

/** Build the `tool:<name>` switch id. */
export function toolId(name: string): string {
  return `tool:${name}`
}

export function mcpServersInCall(name: string, knownServers: readonly string[]): string[] {
  return knownServers.filter(server => name.startsWith(`mcp__${server}__`))
}

function mcpServerOf(name: string, knownServers?: readonly string[]): string | undefined {
  if (knownServers !== undefined) {
    let best: string | undefined
    for (const server of mcpServersInCall(name, knownServers)) {
      if (best === undefined || server.length > best.length) best = server
    }
    if (best !== undefined) return best
  }
  return MCP_NAME.exec(name)?.[1]
}

export function attributeCall(name: string, args: unknown, knownServers?: readonly string[]): string | undefined {
  if (name === SKILL_TOOL_NAME) {
    const skillName = (args as { name?: unknown } | null | undefined)?.name
    return typeof skillName === 'string' && skillName !== '' ? skillId(skillName) : undefined
  }
  if (MCP_RESOURCE_TOOLS.has(name)) {
    const server = (args as { server?: unknown } | null | undefined)?.server
    return typeof server === 'string' && server !== '' ? mcpId(server) : toolId(name)
  }
  const server = mcpServerOf(name, knownServers)
  return server !== undefined ? mcpId(server) : toolId(name)
}

/**
 * A drift sink: called with a stable key and a message when a framework surface
 * this path reads returns a shape it did not expect. Passing one lets the
 * inventory turn a silent shape drift (e.g. `skills.snapshot()` no longer
 * exposing a `skills` array) into a warn-once alarm instead of an empty list
 * the operator cannot distinguish from "genuinely nothing to switch". Optional:
 * omitting it keeps `collectInventory` a pure read, so unit tests need no sink.
 */
export type DriftSink = (key: string, message: string) => void

/**
 * Enumerate every switchable capability for one agent scope. Pure read: it
 * registers nothing and mutates no state.
 * @param ctx - a context that can read `skills` and `tools`.
 * @param scope - the agent scope key to view, or undefined for the global view.
 * @param cwd - the agent's session cwd, so project-level skill roots
 *   (`<projectRoot>/.dsh/skills`, `<projectRoot>/.agents/skills`) are
 *   discovered; omitted (or `''`) yields only the user/bundled roots.
 * @param onDrift - optional warn-once sink for unexpected framework reads.
 * @returns descriptors in tab order (skills, then mcps, then tools), each tab
 *   sorted by name.
 */
export async function collectInventory(
  ctx: Context,
  scope: ScopeKey | undefined,
  cwd?: string,
  onDrift?: DriftSink,
): Promise<CapabilityDescriptor[]> {
  return (await collectInventorySnapshot(ctx, scope, cwd, onDrift)).descriptors
}

export async function collectInventorySnapshot(
  ctx: Context,
  scope: ScopeKey | undefined,
  cwd?: string,
  onDrift?: DriftSink,
): Promise<{ descriptors: CapabilityDescriptor[]; mcpServers: string[] }> {
  const skills = await collectSkills(ctx, scope, cwd, onDrift)
  const promptSurface = await collectPromptSurface(ctx, scope, onDrift)
  const { mcps, tools } = collectTools(ctx, scope, onDrift, promptSurface.mcpServers)
  const prompts = promptSurface.rows
  const approval = collectApprovalGate(ctx)
  const guards = collectGuards()
  return {
    descriptors: [...skills, ...mcps, ...tools, ...prompts, ...approval, ...guards],
    mcpServers: promptSurface.mcpServers,
  }
}

/** Skill rows: one per model-invocable skill, sorted by name. */
async function collectSkills(
  ctx: Context,
  scope: ScopeKey | undefined,
  cwd: string | undefined,
  onDrift?: DriftSink,
): Promise<CapabilityDescriptor[]> {
  const options: { scope?: ScopeKey, cwd?: string } = {}
  if (scope !== undefined) options.scope = scope
  if (cwd !== undefined && cwd !== '') options.cwd = cwd
  try {
    const snapshot = await ctx.skills.snapshot(options)
    // Contract: `snapshot.skills` is an array of summaries. If an upgrade changes
    // that shape, treat it as "no skills" (safe: nothing to switch) but alarm, so
    // an empty skills tab reads as a drift signal rather than a silent blank.
    if (!Array.isArray(snapshot?.skills)) {
      onDrift?.('skills.snapshot.shape', 'capability-toggle: skills.snapshot() returned no `skills` array '
        + '(DSH skills surface may have changed); the skills tab will be empty.')
      return []
    }
    return snapshot.skills
      .map((skill: SkillSummary): CapabilityDescriptor => ({
        id: skillId(skill.name),
        name: skill.name,
        description: skill.description,
        kind: 'skill',
      }))
      .sort(byName)
  } catch (error) {
    onDrift?.('skills.snapshot.error', 'capability-toggle: skills.snapshot() failed '
      + `(${error instanceof Error ? error.message : String(error)}); the skills tab will be empty.`)
    return []
  }
}

/**
 * Tool rows split into MCP server groups and plain tools. The `skill` tool
 * itself is excluded — skills are switched on the skills tab, and denying the
 * loader tool would be a coarser, confusing duplicate.
 */
function collectTools(
  ctx: Context,
  scope: ScopeKey | undefined,
  onDrift?: DriftSink,
  knownServers?: readonly string[],
): { mcps: CapabilityDescriptor[]; tools: CapabilityDescriptor[] } {
  const mcpMembers = new Map<string, McpMemberTool[]>()
  const plain: CapabilityDescriptor[] = []

  // Contract: `getAll(scope)` is an iterable of `{ name, description? }`, and
  // throws when no root is available or a root composition conflicts. Either
  // failure yields nothing, with a drift alarm, rather than aborting reconcile
  // and dropping enforcement for every other family.
  let definitions: ReturnType<typeof ctx.tools.getAll>
  try {
    definitions = ctx.tools.getAll(scope)
  } catch (error) {
    onDrift?.('tools.getAll.error', 'capability-toggle: tools.getAll() failed '
      + `(${error instanceof Error ? error.message : String(error)}); the tools and MCP tabs will be empty.`)
    return { mcps: [], tools: [] }
  }
  if (definitions == null || typeof (definitions as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') {
    onDrift?.('tools.getAll.shape', 'capability-toggle: tools.getAll() is not iterable '
      + '(DSH tools surface may have changed); the tools and MCP tabs will be empty.')
    return { mcps: [], tools: [] }
  }

  for (const schema of definitions) {
    // Contract: every schema carries a string `name`. A non-string means the
    // tool-schema shape drifted; skip the bad entry (rather than throwing or
    // minting a `tool:undefined` switch) and alarm once.
    if (typeof schema?.name !== 'string') {
      onDrift?.('tools.getAll.name', 'capability-toggle: a tool schema had no string `name` '
        + '(DSH tool-schema shape may have changed); that entry is skipped.')
      continue
    }
    if (schema.name === SKILL_TOOL_NAME) continue
    const server = mcpServerOf(schema.name, knownServers)
    if (server !== undefined) {
      const list = mcpMembers.get(server) ?? []
      list.push({ name: schema.name, description: schema.description ?? '' })
      mcpMembers.set(server, list)
      continue
    }
    plain.push({
      id: toolId(schema.name),
      name: schema.name,
      description: schema.description ?? '',
      kind: 'tool',
    })
  }

  const mcps: CapabilityDescriptor[] = [...mcpMembers.entries()]
    .map(([server, members]): CapabilityDescriptor => ({
      id: mcpId(server),
      name: server,
      description: `MCP server "${server}" — ${members.length} tool(s)`,
      kind: 'mcp',
      memberTools: members.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    }))
    .sort(byName)

  plain.sort(byName)
  return { mcps, tools: plain }
}

/** Sort descriptors by display name using code-point order. */
function byName(a: CapabilityDescriptor, b: CapabilityDescriptor): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

export function disabledInventoryIds(
  overrides: LayeredOverrides,
  descriptors: readonly CapabilityDescriptor[],
): Set<string> {
  const disabled = new Set(disabledIds(overrides, descriptors.map(d => d.id)))
  for (const map of [overrides.session, overrides.project, overrides.global]) {
    for (const id of Object.keys(map)) {
      const tracked = (id.startsWith('tool:') && id.length > 'tool:'.length)
        || (id.startsWith('prompt:') && id.length > 'prompt:'.length)
        || MCP_GROUP_ID.test(id)
      if (tracked && isDisabled(overrides, id)) disabled.add(id)
    }
  }
  return disabled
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
export function deniedToolNames(
  descriptors: readonly CapabilityDescriptor[],
  disabledIds: ReadonlySet<string>,
): string[] {
  const denied = new Set<string>()
  for (const d of descriptors) {
    if (!disabledIds.has(d.id)) continue
    if (d.kind === 'tool') denied.add(d.name)
    else if (d.kind === 'mcp' && d.memberTools !== undefined) {
      for (const m of d.memberTools) denied.add(m.name)
    }
  }
  for (const id of disabledIds) {
    if (id.startsWith('tool:') && id.length > 'tool:'.length) denied.add(id.slice('tool:'.length))
  }
  return [...denied].filter(name => name !== RUN_CODE_NAME)
}

/**
 * The disabled skill names from an inventory, for scoped shadowing.
 * @param descriptors - the inventory.
 * @param disabledIds - the switch ids resolved to disabled.
 * @returns the skill names to shadow with a non-model-invocable stub.
 */
export function disabledSkillNames(
  descriptors: readonly CapabilityDescriptor[],
  disabledIds: ReadonlySet<string>,
): string[] {
  const names: string[] = []
  for (const d of descriptors) {
    if (d.kind === 'skill' && disabledIds.has(d.id)) names.push(d.name)
  }
  return names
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
export function disabledToolGuidanceSections(disabledIds: ReadonlySet<string>): string[] {
  const names = new Set<string>()
  for (const id of disabledIds) {
    if (id.startsWith('tool:') && id.length > 'tool:'.length) names.add(id)
  }
  return [...names]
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
export function disabledMcpInstructionSections(disabledIds: ReadonlySet<string>): string[] {
  const names = new Set<string>()
  for (const id of disabledIds) {
    if (!MCP_GROUP_ID.test(id)) continue
    names.add(id)
    names.add(`${id}:tools`)
  }
  return [...names]
}
