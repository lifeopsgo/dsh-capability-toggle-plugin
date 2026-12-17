import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { FRAMEWORK_CONTRACT } from '../src/host/self-check.ts'

const src = (rel: string): string => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')

test('the plugin injects exactly the services its contract names', () => {
  const index = src('index.ts')
  const inject = index.match(/export const inject = \[([^\]]*)\]/)
  assert.ok(inject, 'the plugin must declare its inject list')
  const names = (inject[1].match(/'([^']+)'/g) ?? []).map(s => s.replaceAll("'", ''))
  assert.deepEqual([...names].sort(), [...FRAMEWORK_CONTRACT.requiredServices].sort(),
    `inject and the self-check contract must agree; inject saw [${names.join(', ')}]`)
})

test('named routes delegate authentication to the DSH 0.3 WebServer', () => {
  const http = src('host/http.ts')
  // DSH 0.3 removed connection.requestRejection; route admission now happens
  // before the handler through the WebRoute auth policy.
  assert.doesNotMatch(http, /requestRejection|resolveAuth|ctx\.get\('connection'\)/,
    'the plugin must not keep the retired host auth seam')
  const registrations = http.match(/ctx\.webServer\.register\(/g) ?? []
  assert.equal(registrations.length, 5, 'expected the five capability-toggle routes')
  assert.equal((http.match(/auth: 'required'/g) ?? []).length, registrations.length,
    'every named route must opt into the required-auth policy')
})
