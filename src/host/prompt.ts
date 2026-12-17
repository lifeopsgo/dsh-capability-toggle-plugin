/**
 * Prompt-context capability family: switchable system-prompt contributions
 * beyond tools and skills.
 *
 * Unlike tools/skills — enumerated live from their registries — the promptable
 * surface is a CURATED ALLOWLIST. The `dsh-system-prompt` registry exposes many
 * sections/contexts, but only a few are SAFE to gate per scope:
 *
 *   - `deployment:persona-prefix` / `deployment:persona-suffix` — the
 *                              deployment persona; empty text is a documented
 *                              first-class state, so shadowing them is safe.
 *   - `sandbox:policy`       — runtime-context telling the model the sandbox
 *   - `approval:policy`        mode / approval policy. Gating only changes what
 *                              the model is TOLD, never what is ENFORCED (the
 *                              owning services keep running).
 *   - a coarse "hide all runtime context" switch backed by
 *     `suppressRuntimeContext()`.
 *
 * Deliberately EXCLUDED (would break the model or the render):
 *   - `harness:identity`            — the model's framework grounding.
 *   - `tools:code-only`/`tools:sdk` — protocol-critical in code-presentation.
 *   - `provider`/`model`/`cwd`      — strict-interpolated variables; shadowing
 *                                     one to empty throws at render.
 *
 * Every gate is the SAME mechanism tools/skills use: register a same-name entry
 * in the agent's scope. A scoped same-name section/context shadows the global
 * one (nearest-scope-wins in the assembly merge) and, being empty, is dropped
 * at render — so the model no longer reads it, while the owning service is
 * untouched. All registrations are Cordis effects (return a disposer).
 *
 * Presence is PROBED, not assumed: `assemble({ scope })` reports which section
 * and context names are actually active for this scope, so a deployment that
 * never registered `sandbox:policy` simply shows no switch for it.
 *
 * @module dsh-capability-toggle-plugin/host/prompt
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
// Loads the `ctx.systemPrompt` augmentation onto Context (declaration merging).
import type {} from '@deepseek-ai/dsh-system-prompt'

import type { CapabilityDescriptor } from '../shared/types.ts'
import type { DriftSink } from './inventory.ts'

/** Prefix for a prompt-section gate switch id: `prompt:section:<name>`. */
const SECTION_PREFIX = 'prompt:section:'
/** Prefix for a prompt-context gate switch id: `prompt:context:<name>`. */
const CONTEXT_PREFIX = 'prompt:context:'
/**
 * The single coarse runtime-context suppressor switch id. Unlike the other
 * prompt ids (`prompt:section:<name>` / `prompt:context:<name>`, 3 segments,
 * each targeting one or more registry entries), this is an intentionally bare
 * 2-segment singleton: it shadows no specific name, it toggles the all-or-
 * nothing `suppressRuntimeContext()` seam, so there is no `<name>` to carry.
 */
export const RUNTIME_SUPPRESS_ID = 'prompt:runtime'

/**
 * A safe-to-gate prompt entry in the curated allowlist. `render` names the
 * i18n key suffix the UI uses for this row's label/description.
 */
interface PromptGateSpec {
  /** The stable switch id suffix after the family prefix. */
  readonly id: string
  /** The registry entries this switch shadows, with their framework orders. */
  readonly targets: readonly (readonly [string, number])[]
  /** i18n suffix: the UI reads `prompt.<key>.name` / `prompt.<key>.desc`. */
  readonly key: string
}

/**
 * Curated allowlist of safe-to-gate SECTIONS. Orders mirror the framework's own
 * registrations so the shadow lands at the same ordinal (irrelevant once empty,
 * but keeps the intent legible).
 */
const SECTION_GATES: readonly PromptGateSpec[] = [
  { id: 'deployment:persona', targets: [['deployment:persona-prefix', 0], ['deployment:persona-suffix', 10200]], key: 'persona' },
]

/**
 * Curated allowlist of safe-to-gate CONTEXTS (runtime-context snapshots). These
 * only change what the model is told; the sandbox/approval services still run.
 */
const CONTEXT_GATES: readonly PromptGateSpec[] = [
  { id: 'sandbox:policy', targets: [['sandbox:policy', 110]], key: 'sandbox' },
  { id: 'approval:policy', targets: [['approval:policy', 115]], key: 'approval' },
]

/** Build the `prompt:section:<name>` switch id. */
function sectionId(registryName: string): string {
  return `${SECTION_PREFIX}${registryName}`
}

/** Build the `prompt:context:<name>` switch id. */
function contextId(registryName: string): string {
  return `${CONTEXT_PREFIX}${registryName}`
}

/**
 * Enumerate the promptable capabilities that ACTUALLY exist for one scope.
 *
 * Probes the live assembly for this scope and keeps only allowlisted names that
 * are present, plus the always-available coarse runtime suppressor. Pure read:
 * `assemble` registers nothing. Returns `[]` when there is no scope: prompt
 * switches are per-agent, and an empty global shadow would affect every agent.
 * Returns `[]` when `systemPrompt` is unavailable.
 *
 * @param ctx - a context that can read `systemPrompt` (the scoped ctx).
 * @param scope - the agent scope key; undefined disables prompt gating.
 * @returns descriptors carrying the i18n key in `name` (the UI resolves it).
 */
export async function collectPromptGates(
  ctx: Context,
  scope: ScopeKey | undefined,
): Promise<CapabilityDescriptor[]> {
  return (await collectPromptSurface(ctx, scope)).rows
}

export async function collectPromptSurface(
  ctx: Context,
  scope: ScopeKey | undefined,
  onDrift?: DriftSink,
): Promise<{ rows: CapabilityDescriptor[]; mcpServers: string[] }> {
  if (scope === undefined) return { rows: [], mcpServers: [] }
  const system = ctx.get('systemPrompt')
  if (system === undefined) return { rows: [], mcpServers: [] }

  const runtimeRow: CapabilityDescriptor = { id: RUNTIME_SUPPRESS_ID, name: 'runtime', description: '', kind: 'prompt' }
  let assembly: Awaited<ReturnType<typeof system.assemble>>
  try {
    assembly = await system.assemble({ scope })
  } catch (error) {
    onDrift?.('prompt.assemble.error', 'capability-toggle: systemPrompt.assemble() failed '
      + `(${error instanceof Error ? error.message : String(error)}); the prompt family will offer only the runtime suppressor.`)
    return { rows: [runtimeRow], mcpServers: [] }
  }
  const sectionNames = new Set<string>()
  const contextNames = new Set<string>()
  try {
    const sections = assembly?.sections
    const contexts = assembly?.contexts
    if (!Array.isArray(sections) || !Array.isArray(contexts)) throw new Error('sections or contexts is not an array')
    for (const section of sections) sectionNames.add(section.name)
    for (const context of contexts) contextNames.add(context.name)
  } catch (error) {
    onDrift?.('prompt.assemble.shape', 'capability-toggle: systemPrompt.assemble() returned a malformed surface '
      + `(${error instanceof Error ? error.message : String(error)}); the prompt family will offer only the runtime suppressor.`)
    return { rows: [runtimeRow], mcpServers: [] }
  }

  const rows: CapabilityDescriptor[] = []
  for (const gate of SECTION_GATES) {
    if (gate.targets.some(([name]) => sectionNames.has(name))) {
      rows.push({ id: sectionId(gate.id), name: gate.key, description: gate.targets.map(([name]) => name).join(', '), kind: 'prompt' })
    }
  }
  for (const gate of CONTEXT_GATES) {
    if (gate.targets.some(([name]) => contextNames.has(name))) {
      rows.push({ id: contextId(gate.id), name: gate.key, description: gate.targets.map(([name]) => name).join(', '), kind: 'prompt' })
    }
  }
  // The coarse runtime suppressor is always offered when there is a scope: it
  // needs no pre-existing registration to shadow, it simply adds a suppressor.
  rows.push(runtimeRow)

  const mcpServers = new Set<string>()
  for (const name of sectionNames) {
    const match = /^mcp:([A-Za-z0-9_-]{1,32})(?::tools)?$/.exec(name)
    if (match !== null) mcpServers.add(match[1] as string)
  }
  return { rows, mcpServers: [...mcpServers] }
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
export function attemptShadow(
  register: () => () => void,
  onDrift: DriftSink | undefined,
  what: string,
): (() => void) | undefined {
  try {
    return register()
  } catch (error) {
    onDrift?.(
      'prompt.shadow.register',
      `capability-toggle: shadow for ${what} could not be registered: ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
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
export function applyPromptGates(
  scopedCtx: Context,
  descriptors: readonly CapabilityDescriptor[],
  disabledIds: ReadonlySet<string>,
  onDrift?: DriftSink,
): Array<() => void> {
  const disposers: Array<() => void> = []
  const system = scopedCtx.get('systemPrompt')
  if (system === undefined) return disposers

  const applied = new Set<string>()
  const applyGate = (gateId: string): void => {
    if (applied.has(gateId)) return
    applied.add(gateId)
    if (gateId === RUNTIME_SUPPRESS_ID) {
      const dispose = attemptShadow(
        () => system.suppressRuntimeContext(),
        onDrift,
        'runtime-context suppressor',
      )
      if (dispose !== undefined) disposers.push(dispose)
      return
    }
    if (gateId.startsWith(SECTION_PREFIX)) {
      const id = gateId.slice(SECTION_PREFIX.length)
      const spec = SECTION_GATES.find(g => g.id === id)
      for (const [registryName, order] of spec?.targets ?? [[id, 0] as const]) {
        const dispose = attemptShadow(
          () => system.section({ name: registryName, order, text: '' }),
          onDrift,
          `prompt section "${registryName}"`,
        )
        if (dispose !== undefined) disposers.push(dispose)
      }
      return
    }
    if (gateId.startsWith(CONTEXT_PREFIX)) {
      const id = gateId.slice(CONTEXT_PREFIX.length)
      const spec = CONTEXT_GATES.find(g => g.id === id)
      for (const [registryName, order] of spec?.targets ?? [[id, 100] as const]) {
        const dispose = attemptShadow(
          () => system.context({ name: registryName, order, text: '' }),
          onDrift,
          `prompt context "${registryName}"`,
        )
        if (dispose !== undefined) disposers.push(dispose)
      }
    }
  }
  for (const d of descriptors) {
    if (d.kind !== 'prompt' || !disabledIds.has(d.id)) continue
    applyGate(d.id)
  }
  for (const id of disabledIds) {
    if (applied.has(id)) continue
    if (id === RUNTIME_SUPPRESS_ID
      || SECTION_GATES.some(g => sectionId(g.id) === id)
      || CONTEXT_GATES.some(g => contextId(g.id) === id)) applyGate(id)
  }
  return disposers
}
