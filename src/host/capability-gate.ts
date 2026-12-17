import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'

import type { LayeredOverrides } from '../shared/types.ts'
import { isDisabled } from '../shared/resolve.ts'
import { attributeCall, disabledInventoryIds, toolId } from './inventory.ts'

export type CapabilityGateDecision =
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'pass' }

const FAIL_CLOSED_REASON
  = 'Blocked: the capability switch could not be resolved for this call, so it was denied (fail closed).'

function deny(id: string): CapabilityGateDecision {
  return { action: 'deny', reason: `Blocked: capability-toggle has this capability (${id}) switched off.` }
}

export function evaluateCapabilityGate(
  readLayered: () => LayeredOverrides,
  exec: { readonly name?: unknown; readonly arguments?: unknown } | null | undefined,
): CapabilityGateDecision {
  try {
    const name = typeof exec?.name === 'string' ? exec.name : undefined
    const args = name === undefined ? undefined : exec?.arguments
    if (name !== undefined && name.startsWith('mcp__')) {
      const overrides = readLayered()
      for (const id of disabledInventoryIds(overrides, [])) {
        if (id.startsWith('mcp:') && name.startsWith(`mcp__${id.slice('mcp:'.length)}__`)) return deny(id)
      }
      return isDisabled(overrides, toolId(name)) ? deny(toolId(name)) : { action: 'pass' }
    }
    const id = name !== undefined ? attributeCall(name, args) : undefined
    if (id === undefined) return { action: 'pass' }
    const overrides = readLayered()
    if (isDisabled(overrides, id)) return deny(id)
    if (name !== undefined) {
      const own = toolId(name)
      if (own !== id && isDisabled(overrides, own)) return deny(own)
    }
    return { action: 'pass' }
  } catch {
    return { action: 'deny', reason: FAIL_CLOSED_REASON }
  }
}

export function applyCapabilityGate(
  scopedCtx: Context,
  readLayered: () => LayeredOverrides,
): () => void {
  return scopedCtx.on('tools/pre-execute', (exec, next) => {
    const decision = evaluateCapabilityGate(readLayered, exec)
    if (decision.action === 'pass') return next()
    return Promise.resolve({ kind: 'deny', reason: decision.reason } as const)
  }, { prepend: true })
}
