/**
 * Mount this plugin on the real LLM service from the installed DSH packages.
 *
 * Every other test in this directory stubs the host context, because that is
 * what makes it a *unit* test: `test/adapter.test.mjs` drives the published
 * `PiAiAdapter`, and `test/live-config.test.mjs` drives the mount logic. Neither
 * can notice a change in what the seam itself accepts — a renamed registration
 * method, a directory entry that gains a required field, an offer that is
 * rejected at registration time, or a disposal that leaves the registry dirty.
 *
 * So this file boots `LlmRuntime` (the service `dsh-llm` exports) in a plain
 * Cordis context and mounts the plugin through it the way the loader does. It
 * is the compatibility guard for the next DSH upgrade: if the seam this package
 * registers on moves, this fails here rather than as a plugin the app refuses to
 * load.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'

import { FALLBACK_MODELS, ROUTE } from '../lib/catalog.js'
import * as plugin from '../lib/index.js'

/** The listing the stubbed endpoint serves: one advertised id, one filtered out. */
const LISTING = {
  object: 'list',
  data: [{ id: 'glm-5.3' }, { id: 'qwen3-tts-flash' }],
}

const DISCOVERY = 'https://endpoint.example/v1'

/**
 * Boot a host context with the real LLM service, a credential stub, and this
 * plugin.
 *
 * The credential service is injected as a plain object because this package only
 * ever calls `resolve(ref)` on it; a real one lives in `dsh-credentials-local`,
 * which is not a dependency of this package.
 *
 * @returns the context, the requests the stub endpoint answered, and the
 *   `llm/adapters-updated` announcements.
 */
async function mount() {
  const requests = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    requests.push(String(url))
    return new Response(JSON.stringify(LISTING), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const announcements = []
  const root = new Context()
  let disposed = false
  try {
    root.on('llm/adapters-updated', () => announcements.push('updated'))
    root.provide('credentials', { resolve: async () => ({ value: 'sk-test' }) })
    await root.plugin(LlmRuntime, {})
    await root.plugin(plugin, {
      models: FALLBACK_MODELS,
      baseURL: DISCOVERY,
      discovery: { waitMs: 50 },
    })
  } catch (error) {
    // A refused mount is the failure this file exists to report, so leave the
    // process as it found it before rethrowing.
    await root.fiber.dispose()
    globalThis.fetch = originalFetch
    throw error
  }

  return {
    root,
    requests,
    announcements,
    /** Tear the host down; safe to call twice, so a failure cannot leak the fetch stub. */
    async dispose() {
      if (disposed) return
      disposed = true
      await root.fiber.dispose()
      globalThis.fetch = originalFetch
    },
  }
}

/** Poll until `check()` returns true, so a test never races the listing. */
async function eventually(check, what) {
  for (let turn = 0; turn < 100; turn += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${what}`)
}

test('the real LLM service accepts the route, the directory row, and the offer', async () => {
  const host = await mount()
  try {
    assert.deepEqual(host.root.llm.listProviders(), [{ id: ROUTE, name: 'Aliyun DashScope' }])
    assert.ok(
      host.requests.some((url) => url.startsWith(`${DISCOVERY}/models`)),
      'the mount reads the configured endpoint',
    )

    const [entry] = host.root.llm.listConfigurableProviders()
    assert.equal(entry.provider, ROUTE)
    assert.equal(entry.settingsNs, 'llm-aliyun')
    assert.deepEqual(entry.settingsPath, [])

    // The discovered catalog reaches the route through the seam itself, and the
    // mount announced the swap the model picker re-reads on.
    await eventually(
      async () => (await host.root.llm.listModels(ROUTE)).some((model) => model.id === 'glm-5.3'),
      'the endpoint listing to be advertised',
    )
    const models = await host.root.llm.listModels(ROUTE)
    assert.deepEqual(
      models.map((model) => model.id),
      ['glm-5.3'],
      'the listing decides membership, and the chat filter drops the rest',
    )
    assert.ok(host.announcements.length > 0, 'the moved catalog must be announced')
  } finally {
    await host.dispose()
  }
})

test('the model-discovery offer is served through the seam', async () => {
  const host = await mount()
  try {
    // A settings surface interrogates a draft endpoint, not the saved route, so
    // this proves the registered callback is reachable with the seam's own
    // request shape and gets the capacities this package already knows.
    const probed = await host.root.llm.discoverModels('llm-aliyun', { baseURL: 'https://probe.example/v1' })
    assert.deepEqual(probed.map((model) => model.id), ['glm-5.3', 'qwen3-tts-flash'])
    const known = probed.find((model) => model.id === 'glm-5.3')
    const shipped = FALLBACK_MODELS.find((model) => model.id === 'glm-5.3')
    assert.equal(known.contextWindow, shipped.contextWindow)
    assert.equal(known.maxTokens, shipped.maxTokens)
  } finally {
    await host.dispose()
  }
})

test('disposing the mount withdraws everything it registered', async () => {
  const host = await mount()
  try {
    // The service instance outlives its registration on the context, and the
    // registries it keeps are what the teardown has to clear.
    const llm = host.root.llm
    await eventually(
      async () => (await llm.listModels(ROUTE)).length > 0,
      'the route to answer its catalog',
    )
    await host.dispose()

    assert.deepEqual(llm.listProviders(), [], 'the route is released with the plugin')
    assert.deepEqual(llm.listConfigurableProviders(), [], 'the Models-page row is released too')
    await assert.rejects(
      () => llm.discoverModels('llm-aliyun', { baseURL: DISCOVERY }),
      /no model discovery is registered/,
    )
  } finally {
    await host.dispose()
  }
})
