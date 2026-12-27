/**
 * Tests for dsh-rea-agents.
 *
 * The host half is exercised through its exported plugin shape and through the
 * HTTP handler it registers, with `webServer.register` captured instead of a
 * real server. No network, no pnpm and no package installation happen here:
 * the suite covers the decisions this plugin makes — which profile it targets,
 * how it reads an installed copy, which version a lookup reports, and how it
 * words an install that landed somewhere other than the newest release.
 *
 * Run with `node test/run.mjs`.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const plugin = await import('../lib/index.js')

let passed = 0
const failures = []

/** Run one named case, recording a failure instead of aborting the suite. */
async function test(name, run) {
  try {
    await run()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (error) {
    failures.push({ name, error })
    process.stdout.write(`  FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

/** Build a throwaway profile directory and return its path. */
async function makeProfile() {
  const dir = await mkdtemp(join(tmpdir(), 'rea-agents-test-'))
  await writeFile(join(dir, 'package.json'), `${JSON.stringify({ name: 'fixture-profile', private: true }, null, 2)}\n`, 'utf8')
  return dir
}

/** Write an installed-looking package into a profile. */
async function pretendInstalled(dir, version, engines = { node: '>=22.19.0' }) {
  const pkgDir = join(dir, 'node_modules', 'rea-agents')
  await mkdir(join(pkgDir, 'scripts'), { recursive: true })
  await writeFile(
    join(pkgDir, 'package.json'),
    `${JSON.stringify({ name: 'rea-agents', version, engines }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(join(pkgDir, 'scripts', 'rea.mjs'), '// fixture entry\n', 'utf8')
  return pkgDir
}

/**
 * Mount the plugin with a fake web server and return a `call` that drives its
 * handler with a synthetic request.
 */
function mount(dir) {
  let handler
  let route
  const effects = []
  const ctx = {
    webServer: {
      register(registration) {
        route = registration
        handler = registration.handler
        return () => {}
      },
    },
    get(name) {
      if (name === 'profileContext') return { dir, patchPath: join(dir, 'cordis.patch.yml') }
      return undefined
    },
    effect(factory) {
      effects.push(factory())
    },
  }
  plugin.apply(ctx)

  /** Issue one request against the registered handler. */
  const call = async (route, body, method = 'GET') => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const request = Readable.from(payload === '' ? [] : [Buffer.from(payload, 'utf8')])
    request.method = method
    request.url = `/rea-agents${route}`
    request.socket = { remoteAddress: '127.0.0.1' }
    let status = 0
    let text = ''
    const response = {
      writeHead(code) { status = code },
      end(chunk) { text += String(chunk ?? '') },
    }
    await handler(request, response)
    const answer = { status, body: text === '' ? undefined : JSON.parse(text) }

    // A long action answers 202 and finishes host-side; follow it the way the
    // card does, so every test still asserts the real end state rather than the
    // acknowledgement. Without this the suite would silently begin passing on
    // "started" replies and stop checking whether anything actually landed.
    if (answer.status === 202 && answer.body && typeof answer.body.job === 'string') {
      const final = await waitForJob(answer.body.job)
      return { status: 202, body: { ...answer.body, ...final } }
    }
    return answer
  }

  /** Poll a job to completion, bounded so a hung job fails the test instead of freezing it. */
  const waitForJob = async (jobId) => {
    const startedAt = Date.now()
    for (;;) {
      const request = Readable.from([])
      request.method = 'GET'
      request.url = `/rea-agents/job?id=${encodeURIComponent(jobId)}`
      request.socket = { remoteAddress: '127.0.0.1' }
      let text = ''
      const response = { writeHead() {}, end(chunk) { text += String(chunk ?? '') } }
      await handler(request, response)
      const payload = JSON.parse(text)
      if (payload.running === false) return payload
      if (Date.now() - startedAt > 60_000) throw new Error(`job ${jobId} did not finish`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  return { call, effects, route }
}

/**
 * The refusal the field reported, reproduced verbatim — including the line wrap
 * between "within" and "the minimumReleaseAge cutoff", which is where pnpm puts
 * a newline when it wraps to the terminal width. A parser that assumed a space
 * there would find no offender and the retry would silently never happen.
 */
const POLICY_REFUSAL = [
  '? Verifying lockfile against supply-chain policies (14 entries)...',
  '\u2717 Lockfile failed supply-chain policy check (14 entries in 367ms)',
  'Lockfile is up to date, resolution step is skipped',
  '',
  'Error: ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
  '',
  '  \u00d7 adding a new package',
  '  \u2570\u2500\u25b6 1 lockfile entries failed verification:',
  '        dshmarket@1.66.36 was published at 2026-10-17T17:27:43.260Z, within',
  '      the minimumReleaseAge cutoff (2026-10-17T15:59:14.664Z)',
  '',
].join('\n')

/** A refusal naming the package the plugin is itself installing. */
const TARGET_REFUSAL = [
  'Error: ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
  '',
  '  \u00d7 adding a new package',
  '  \u2570\u2500\u25b6 1 lockfile entries failed verification:',
  '        rea-agents@6.7.0 was published at 2026-10-18T08:12:00.000Z, within',
  '      the minimumReleaseAge cutoff (2026-10-18T09:00:00.000Z)',
  '',
].join('\n')

/**
 * Install a stub pnpm for one profile and point the plugin at it.
 *
 * The plugin resolves its command through `DSH_PNPM_PATH`, which is also the
 * documented override, so the suite drives the real code path — including the
 * argument vector it builds — rather than a mock of it.
 *
 * @param dir - the profile directory.
 * @param replies - in-order answers, see test/pnpm-stub.mjs.
 * @returns the stub's state directory, for reading back the invocations.
 */
async function makeStub(dir, replies) {
  const stateDir = join(dir, 'stub')
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(stateDir, 'responses.json'), `${JSON.stringify(replies)}\n`, 'utf8')
  await writeFile(join(stateDir, 'calls.jsonl'), '', 'utf8')
  process.env.DSH_PNPM_PATH = fileURLToPath(new URL('./pnpm-stub.mjs', import.meta.url))
  process.env.REA_STUB_DIR = stateDir
  return stateDir
}

/** Every invocation the stub recorded, in order. */
async function stubCalls(stateDir) {
  const text = await readFile(join(stateDir, 'calls.jsonl'), 'utf8')
  return text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
}

process.stdout.write('dsh-rea-agents\n')

await test('registers exactly one prefix route and no default export surprises', async () => {
  const dir = await makeProfile()
  try {
    let captured
    plugin.apply({
      webServer: { register(route) { captured = route; return () => {} } },
      get() { return undefined },
      effect(factory) { factory() },
    })
    assert.equal(plugin.name, 'dsh-rea-agents')
    assert.deepEqual(plugin.inject, ['webServer'])
    assert.equal(captured.kind, 'prefix')
    assert.equal(captured.path, '/rea-agents')
    assert.equal(typeof captured.handler, 'function')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('the dictionary is bilingual and fully read', async () => {
  // Delegated to the audit script so the two cannot drift: it is the same
  // check a maintainer runs, not a second implementation of it.
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const audit = fileURLToPath(new URL('./dictionary.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [audit], { encoding: 'utf8', timeout: 30_000 })
  assert.equal(result.status, 0, `dictionary audit failed:\n${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /dictionary ok/u)
})

await test('the browser half registers its own bundle configuration', async () => {
  // The controls belong on the plugin's own card, not as another top-level
  // Settings row. Load the browser half with a fake module loader and inspect
  // what it registers.
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const source = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')

  let loaded
  const fakeWindow = {
    __ModuleLoader__: {
      load(definition) { loaded = definition },
    },
  }
  // React is the only external the half requires at load time.
  const fakeRequire = () => ({ createElement() {}, useState() {}, useEffect() {}, useCallback() {} })
  // Execute the bundle against the fake loader: the file expects `window` and
  // `require` in scope and calls `window.__ModuleLoader__.load` itself.
  const evaluate = new Function('window', 'require', source) // eslint-disable-line no-new-func
  evaluate(fakeWindow, fakeRequire)

  assert.equal(loaded.id, 'dsh-rea-agents')
  const exports = loaded.factory(fakeRequire)
  assert.equal(exports.name, 'dsh-rea-agents')
  assert.deepEqual(exports.inject, ['slots'])

  /** Capture what the plugin registers, with a minimal slot ledger. */
  const registered = []
  const ctx = {
    slots: {
      inject(name, factory) {
        assert.equal(name, 'plugins.bundle.config', `unexpected slot ${name}`)
        return factory()
      },
      register(definition, component) {
        // The ledger refuses a keyed registration that names no key, and the
        // page's ledger reads that key before rendering the seat at all. A stub
        // that skips this is what let the controls vanish once, unseen.
        if (definition.name === 'plugins.bundle.config' && definition.key === undefined) {
          throw new Error(`keyed slot "${definition.name}" requires options.key`)
        }
        registered.push({ definition, component })
        return () => {}
      },
    },
    get() { return undefined },
    effect(factory) { factory() },
  }
  exports.apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].definition.name, 'plugins.bundle.config')
  // This plugin owns itself, so it keys the seat by its own package name — the
  // same string the page's ledger checks against the opened package.
  assert.equal(registered[0].definition.key, 'dsh-rea-agents')

  // The seat is also asked for a one-liner; the controls are page-only.
  const BundleConfig = registered[0].component
  assert.equal(BundleConfig({ view: 'summary' }), null)
  assert.equal(BundleConfig({}), null)
})

await test('reports a profile with nothing installed', async () => {
  const dir = await makeProfile()
  try {
    const { call } = mount(dir)
    const answer = await call('/state')
    assert.equal(answer.status, 200)
    assert.equal(answer.body.installed, null)
    assert.equal(answer.body.declared, null)
    assert.equal(answer.body.package, 'rea-agents')
    assert.equal(answer.body.writable, true)
    assert.equal(answer.body.profileDir, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('every route the browser half calls accepts the method it uses', async () => {
  // This guards a 404 that really shipped. The browser half used to infer the
  // method from whether a body was passed, so the two actions that take no
  // arguments — checking the registry, and removing the pin — went out as GETs
  // to routes that only accept POST. The host then answered 404 for a route it
  // does handle, which reads as "no such route" rather than "wrong method".
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const host = readFileSync(fileURLToPath(new URL('../lib/index.js', import.meta.url)), 'utf8')
  const client = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')

  // Routes the host dispatches, spelled as `route === '/x' && request.method === 'Y'`.
  const accepted = new Set(
    [...host.matchAll(/route === '(\/[a-z]+)' && request\.method === '([A-Z]+)'/gu)]
      .map(match => `${match[2]} ${match[1]}`),
  )
  assert.ok(accepted.size >= 5, `expected the host to declare its routes, found ${accepted.size}`)

  // Calls the browser half makes, spelled as `apiGet('x')` / `apiPost('x')`.
  const calls = [...client.matchAll(/api(Get|Post)\('([a-z]+)'/gu)]
    .map(match => ({ method: match[1] === 'Get' ? 'GET' : 'POST', route: `/${match[2]}` }))
  assert.ok(calls.length >= 4, `expected the browser half to call the host, found ${calls.length}`)

  const refused = calls.filter(call => !accepted.has(`${call.method} ${call.route}`))
  assert.deepEqual(
    refused.map(call => `${call.method} ${call.route}`),
    [],
    'the host would answer 404 for these calls',
  )
})

await test('reports the installed version and its pin provenance', async () => {
  const dir = await makeProfile()
  try {
    await pretendInstalled(dir, '6.5.0')
    await mkdir(join(dir, 'dsh-rea-agents'), { recursive: true })
    await writeFile(
      join(dir, 'dsh-rea-agents', 'pin.json'),
      `${JSON.stringify({ version: '6.5.0', pinnedAt: '2026-10-16T00:00:00.000Z', latestKnown: '6.6.0' })}\n`,
      'utf8',
    )
    const { call } = mount(dir)
    const answer = await call('/state')
    assert.equal(answer.body.installed.version, '6.5.0')
    assert.equal(answer.body.installed.pinnedAt, '2026-10-16T00:00:00.000Z')
    assert.equal(answer.body.latestKnown, '6.6.0')
    assert.equal(answer.body.enginesWarning, null, 'a satisfying engines range must not warn')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('declares the pinned version it finds in the profile manifest', async () => {
  const dir = await makeProfile()
  try {
    await writeFile(
      join(dir, 'package.json'),
      `${JSON.stringify({ name: 'fixture-profile', private: true, dependencies: { 'rea-agents': '6.5.0' } }, null, 2)}\n`,
      'utf8',
    )
    await pretendInstalled(dir, '6.5.0')
    const { call } = mount(dir)
    const answer = await call('/state')
    assert.equal(answer.body.declared, '6.5.0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('warns when the installed release wants a newer node', async () => {
  const dir = await makeProfile()
  try {
    await pretendInstalled(dir, '9.0.0', { node: '>=99.0.0' })
    const { call } = mount(dir)
    const answer = await call('/state')
    assert.ok(
      typeof answer.body.enginesWarning === 'string' && answer.body.enginesWarning.includes('99.0.0'),
      `expected a warning naming 99.0.0, got ${JSON.stringify(answer.body.enginesWarning)}`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('rejects a non-loopback caller', async () => {
  const dir = await makeProfile()
  try {
    const { call } = mount(dir)
    const request = Readable.from([])
    request.method = 'GET'
    request.url = '/rea-agents/state'
    request.socket = { remoteAddress: '10.0.0.9' }
    let status = 0
    let text = ''
    let handler
    plugin.apply({
      webServer: { register(route) { handler = route.handler; return () => {} } },
      get() { return { dir } },
      effect(factory) { factory() },
    })
    await handler(request, { writeHead(code) { status = code }, end(chunk) { text += String(chunk ?? '') } })
    assert.equal(status, 403)
    assert.match(text, /loopback/u)
    // The loopback helper is exercised above; `call` stays unused here on purpose.
    void call
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('refuses an install request without a version', async () => {
  const dir = await makeProfile()
  try {
    const { call } = mount(dir)
    const answer = await call('/install', {}, 'POST')
    assert.equal(answer.status, 400)
    assert.equal(answer.body.ok, false)
    assert.match(answer.body.reason, /explicit version/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('refuses a malformed version before running pnpm', async () => {
  const dir = await makeProfile()
  try {
    const { call } = mount(dir)
    const answer = await call('/install', { version: 'not-a-version; rm -rf /' }, 'POST')
    assert.equal(answer.body.ok, false)
    assert.match(answer.body.reason, /unexpected version string/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('answers unknown routes with 404', async () => {
  const dir = await makeProfile()
  try {
    const { call } = mount(dir)
    const answer = await call('/nope')
    assert.equal(answer.status, 404)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('an install or check never creates the user patch layer', async () => {
  const dir = await makeProfile()
  try {
    const { call } = mount(dir)
    // `/check` may or may not reach a registry here; either way the plugin must
    // not write the user's patch layer. The route is driven for its side
    // effects only, so a failed lookup is an acceptable outcome.
    await call('/check', {}, 'POST')
    const patch = join(dir, 'cordis.patch.yml')
    let patchText = null
    try {
      patchText = await readFile(patch, 'utf8')
    } catch {
      patchText = null
    }
    assert.equal(patchText, null, 'the plugin must not create or edit the user patch layer')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('the launcher refuses a call without a profile directory', async () => {
  const dir = await makeProfile()
  try {
    const { spawnSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const launcher = fileURLToPath(new URL('../lib/rea-mcp.mjs', import.meta.url))
    // Called the way the harness would be called if the patch lost its profile
    // argument: the launcher must refuse rather than guess a directory.
    const result = spawnSync(process.execPath, [launcher, 'mcp'], { cwd: dir, encoding: 'utf8', timeout: 30_000 })
    assert.equal(result.status, 1, `expected exit 1, got ${result.status}: ${result.stderr}`)
    assert.match(result.stderr, /without a usable profile directory/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('the launcher names the remedy when the profile holds no pin', async () => {
  const dir = await makeProfile()
  try {
    const { spawnSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const launcher = fileURLToPath(new URL('../lib/rea-mcp.mjs', import.meta.url))
    // A real profile with no rea-agents installed: the launcher must say which
    // button to press instead of resolving some other copy from PATH.
    const result = spawnSync(process.execPath, [launcher, dir, 'mcp'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, NODE_PATH: '' },
    })
    assert.equal(result.status, 1, `expected exit 1, got ${result.status}: ${result.stderr}`)
    assert.match(result.stderr, /press Install|press Update/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('the browser half renders its section for its own bundle', async () => {
  // Delegated to the render harness so the two cannot drift: it drives the
  // registered component with a minimal React and asserts real output. That
  // covers the case this suite's slot stub cannot — a component that returns
  // null, which looks identical to "not registered" on the page.
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const harness = fileURLToPath(new URL('./render.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [harness], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, `render harness failed:\n${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /all passing/u)
})

await test('an update moves the version in place, without removing first', async () => {
  // The update path used to remove the old copy and then add the new one. It is
  // now a single `add`, which is both fewer commands and one less way to fail.
  const dir = await makeProfile()
  const stub = await makeStub(dir, [
    { code: 0, stdout: 'dependencies:\n+ rea-agents 6.7.0\n', install: { version: '6.7.0' } },
  ])
  try {
    const { call } = mount(dir)
    const answer = await call('/update', { version: '6.7.0' }, 'POST')
    assert.equal(answer.body.ok, true, `update failed: ${answer.body.reason}`)
    assert.equal(answer.body.state.installed.version, '6.7.0')
    const calls = await stubCalls(stub)
    assert.equal(calls.length, 1, `expected exactly one pnpm run, saw ${calls.length}`)
    assert.deepEqual(calls[0].argv.slice(0, 3), ['add', 'rea-agents@6.7.0', '--save-exact'])
    assert.ok(!calls.some(c => c.argv.includes('remove')), 'the update must not remove first')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('a policy refusal on an unrelated package is retried with a targeted exemption', async () => {
  // The exact refusal the field reported: pnpm validates the whole lockfile, so
  // an unrelated, too-new dependency blocks moving REA. The retry must name that
  // package and nothing else.
  const dir = await makeProfile()
  const stub = await makeStub(dir, [
    { code: 1, stderr: POLICY_REFUSAL },
    { code: 0, stdout: 'dependencies:\n+ rea-agents 6.7.0\n', install: { version: '6.7.0' } },
  ])
  try {
    const { call } = mount(dir)
    const answer = await call('/update', { version: '6.7.0' }, 'POST')
    assert.equal(answer.body.ok, true, `update failed: ${answer.body.reason}`)
    assert.equal(answer.body.state.installed.version, '6.7.0')
    const calls = await stubCalls(stub)
    assert.equal(calls.length, 2, `expected a single retry, saw ${calls.length} runs`)
    assert.ok(
      !calls[0].argv.some(a => a.startsWith('--config.minimum-release-age-exclude=')),
      'the first attempt must not pre-emptively exempt anything',
    )
    assert.ok(
      calls[1].argv.includes('--config.minimum-release-age-exclude=dshmarket@1.66.36'),
      `the retry must exempt the offending entry, got: ${calls[1].argv.join(' ')}`,
    )
    assert.deepEqual(answer.body.exempted, ['dshmarket@1.66.36'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('the package being installed is never exempted from the waiting period', async () => {
  // Exempting the target would quietly undo the supply-chain policy this plugin
  // exists to respect, so the run must stay failed and say why.
  const dir = await makeProfile()
  const stub = await makeStub(dir, [{ code: 1, stderr: TARGET_REFUSAL }])
  try {
    const { call } = mount(dir)
    const answer = await call('/update', { version: '6.7.0' }, 'POST')
    assert.equal(answer.body.ok, false)
    assert.match(answer.body.reason, /published too recently/u)
    const calls = await stubCalls(stub)
    assert.equal(calls.length, 1, 'a target-only refusal must not be retried')
    assert.deepEqual(answer.body.offenders, ['rea-agents@6.7.0'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('an unparsable refusal never becomes a command-line flag', async () => {
  // The exempt flag is built from pnpm's own words. If pnpm reformats its
  // message, the safe outcome is no retry — not a flag invented from prose.
  const dir = await makeProfile()
  const stub = await makeStub(dir, [
    { code: 1, stderr: 'Error: ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION\n\n  something unexpected\n' },
  ])
  try {
    const { call } = mount(dir)
    const answer = await call('/update', { version: '6.7.0' }, 'POST')
    assert.equal(answer.body.ok, false)
    assert.deepEqual(answer.body.offenders ?? [], [])
    const calls = await stubCalls(stub)
    assert.equal(calls.length, 1, 'nothing to exempt means nothing to retry')
    assert.ok(
      !calls.some(c => c.argv.some(a => a.startsWith('--config.minimum-release-age-exclude='))),
      'no exemption flag may be derived from unparsable text',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('a missing pnpm is named, not reported as a generic failure', async () => {
  // Desktop starts the host with a PATH that carries no pnpm, so the lookup died
  // with "'pnpm' is not recognized ..." and the page showed "pnpm reported a
  // failure" — a sentence that suggests the registry or the request was at
  // fault. The cause is only ever where pnpm was looked for, so it gets its own
  // message naming the one setting that fixes it.
  const dir = await makeProfile()
  const stub = await makeStub(dir, [
    {
      code: 1,
      stderr: "'pnpm' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n",
    },
  ])
  try {
    const { call } = mount(dir)
    const answer = await call('/check', {}, 'POST')
    assert.equal(answer.body.ok, false)
    assert.match(
      String(answer.body.reason),
      /DSH_PNPM_PATH/u,
      `a missing pnpm must name DSH_PNPM_PATH, got ${JSON.stringify(answer.body.reason)}`,
    )
    assert.doesNotMatch(
      String(answer.body.reason),
      /^pnpm reported a failure$/u,
      'a missing pnpm must not fall through to the generic sentence',
    )
    const calls = await stubCalls(stub)
    assert.equal(calls.length, 1, 'the lookup is attempted exactly once')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('a localized missing-pnpm message is still recognized', async () => {
  // The first fix for the missing-pnpm case matched English cmd output only.
  // The live failure arrived on a Chinese Windows install, where cmd answers
  // "'pnpm' 不是内部或外部命令，也不是可运行的程序或批处理文件" — and in the
  // captured output the bytes were GBK-mangled into replacement characters, so
  // no Chinese substring survived either. The classifier therefore keys on the
  // locale-independent facts: empty stdout, no ERR_PNPM_* code, and the command
  // name quoted in stderr. This asserts that shape, using the mangled text the
  // host actually recorded.
  const dir = await makeProfile()
  const mangled = "'pnpm' \u951f\u65a4\u62f7\u951f\u65a4\u62f7\u951f\u8282\u8be7"
    + "\u951f\u65a4\u62f7\u951f\u89e3\u90e8\u951f\u65a4\u62f7\u951f\u7b4b\uff0c"
    + "\u4e5f\u951f\u65a4\u62f7\u951f\u65a4\u62f7\u89d2\u5320\u53ef\u951f\u65a4\u62f7"
    + "\u951f\u65a4\u62f7\u53eb\u7684\u7b79\u951f\u65a4\u62f7\r\n"
  const stub = await makeStub(dir, [{ code: 1, stderr: mangled }])
  try {
    const { call } = mount(dir)
    const answer = await call('/check', {}, 'POST')
    assert.equal(answer.body.ok, false)
    assert.match(
      String(answer.body.reason),
      /DSH_PNPM_PATH/u,
      `localized/mangled output must still name DSH_PNPM_PATH, got ${JSON.stringify(answer.body.reason)}`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('a real pnpm error is not mistaken for a missing binary', async () => {
  // The locale-independent check is broad, so the one thing it must never do is
  // swallow a genuine pnpm error and tell the user to install pnpm. A pnpm that
  // ran names its own failures with an ERR_PNPM_* code and writes them to stderr
  // with an empty stdout, which is exactly the shape the missing-pnpm check sees.
  const dir = await makeProfile()
  const stub = await makeStub(dir, [
    {
      code: 1,
      stderr: ' ERR_PNPM_NO_MATCHING_VERSION  No matching version found for rea-agents@9.9.9\n'
        + 'For help, run: pnpm help view\n',
    },
  ])
  try {
    const { call } = mount(dir)
    const answer = await call('/check', {}, 'POST')
    assert.equal(answer.body.ok, false)
    assert.doesNotMatch(
      String(answer.body.reason),
      /could not be found/u,
      `a registry error must not be reported as a missing pnpm, got ${JSON.stringify(answer.body.reason)}`,
    )
    assert.match(
      String(answer.body.reason),
      /no such version/u,
      'the registry error keeps its own explanation',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('a long install answers immediately instead of holding the connection', async () => {
  // The browser reported `failed to fetch` on a first install. The cause was the
  // action route itself: it awaited pnpm and only then wrote a response, so the
  // request produced no bytes for the ~30 s pnpm takes to unpack rea-agents, and
  // the transport gave up. A successful install was therefore reported as a
  // network failure while the package sat on disk.
  //
  // The route must acknowledge immediately and do the work in the background.
  // This asserts the acknowledgement arrives while pnpm is still running, which
  // is the property that failed — not merely that a job id comes back.
  const dir = await makeProfile()
  const stub = await makeStub(dir, [
    { code: 0, stdout: 'dependencies:\n+ rea-agents 7.1.0\n', install: { version: '7.1.0' }, delayMs: 1500 },
  ])
  try {
    let handler
    const ctx = {
      webServer: { register(route) { handler = route.handler; return () => {} } },
      get(name) {
        if (name === 'profileContext') return { dir, patchPath: join(dir, 'cordis.patch.yml') }
        return undefined
      },
      effect(factory) { factory() },
    }
    plugin.apply(ctx)

    const issue = async (url, method, body) => {
      const payload = body === undefined ? '' : JSON.stringify(body)
      const request = Readable.from(payload === '' ? [] : [Buffer.from(payload, 'utf8')])
      request.method = method
      request.url = url
      request.socket = { remoteAddress: '127.0.0.1' }
      let status = 0
      let text = ''
      const response = {
        writeHead(code) { status = code },
        end(chunk) { text += String(chunk ?? '') },
      }
      await handler(request, response)
      return { status, body: text === '' ? undefined : JSON.parse(text) }
    }

    const startedAt = Date.now()
    const answer = await issue('/rea-agents/install', 'POST', { version: '7.1.0' })
    const elapsed = Date.now() - startedAt

    assert.equal(answer.status, 202, 'a long action must acknowledge with 202')
    assert.equal(answer.body.started, true)
    assert.equal(typeof answer.body.job, 'string', 'the acknowledgement must carry a job id')
    assert.ok(
      elapsed < 1200,
      `the acknowledgement must not wait for pnpm (took ${elapsed} ms against a 1500 ms stub)`,
    )

    // Polling reports the job as running before it finishes, then resolves with
    // the same outcome the synchronous route used to return.
    const first = await issue(`/rea-agents/job?id=${answer.body.job}`, 'GET')
    assert.equal(first.status, 200)
    assert.equal(first.body.running, true, 'the job is still running right after acknowledgement')
    assert.equal(first.body.state.installed, null, 'nothing is installed yet')

    let final = null
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const poll = await issue(`/rea-agents/job?id=${answer.body.job}`, 'GET')
      if (poll.body.running === false) { final = poll.body; break }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.ok(final !== null, 'the job must finish')
    assert.equal(final.ok, true, `the job must report success, got ${JSON.stringify(final.reason)}`)
    assert.equal(final.state.installed.version, '7.1.0')
    assert.deepEqual(final.withheldBuilds, [], 'a clean stub install withholds nothing')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('an unknown job id is reported, not treated as success', async () => {
  // The card polls by id. A vanished job (host restarted, history trimmed) must
  // answer plainly rather than returning `running: false` with no verdict, which
  // a caller could read as "finished successfully".
  const dir = await makeProfile()
  try {
    const { call } = mount(dir)
    const answer = await call('/job?id=job-does-not-exist')
    assert.equal(answer.status, 404)
    assert.equal(answer.body.ok, false)
    assert.match(String(answer.body.reason), /no such job/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await test('the declared DSH range admits the release this plugin is verified on', async () => {
  // The range is a promise about which harness versions the plugin was checked
  // against, and getting it wrong has exactly two failure modes: too narrow and
  // the plugin is refused on a harness it works on, too wide and it is installed
  // onto one nobody tested. Both are silent until a user hits them, so the two
  // facts that must agree — the declared range, and the version recorded in the
  // docs as verified — are asserted here.
  const { readFile } = await import('node:fs/promises')
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  // `engines.dsh` is authoritative: when present, DSH ignores peerDependencies
  // for version compatibility. It is the single source of truth for the range.
  const range = manifest.engines?.dsh
  assert.equal(typeof range, 'string', 'the plugin must declare an engines.dsh range')

  // 0.4.0-rc.1 is the release this plugin half was audited against: the
  // `webServer.register` prefix route (now explicitly `auth: 'anonymous'` since
  // 0.4.0 defaults named routes to `required`), `ctx.profileContext.dir`, the
  // `plugins.bundle.config` slot and its `locale` option, and the MCP client's
  // `serverName`/`transport`/`command`/`args`/`env`/`failOnStartupError` fields
  // all still exist there. The range has to admit it.
  const verified = '0.4.0-rc.1'
  const admitted = satisfiesRange(verified, range)
  assert.ok(admitted, `the declared range ${JSON.stringify(range)} must admit ${verified}`)

  // The plugin supports everything above 0.2.0 (including later prereleases
  // such as 0.4.0-rc.1), so the range is intentionally open-ended: no upper bound.
  assert.doesNotMatch(range, /<\d/u, 'the range must not impose an upper bound')
})

await test('registers its management API as an anonymous route', async () => {
  // DSH 0.4.0 defaults every named route to `auth: 'required'`, which leaves a
  // route meant for the local card unreachable unless it opts into anonymity.
  // The plugin's own loopback check remains the access control.
  const dir = await makeProfile()
  try {
    const { route } = mount(dir)
    assert.equal(route.auth, 'anonymous')
    assert.equal(route.kind, 'prefix')
    assert.equal(route.path, '/rea-agents')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/**
 * Decide whether one version satisfies a range, using the same comparator the
 * harness applies (`includePrerelease`, so `0.4.0-rc.1` can be admitted by a
 * range built from prerelease bounds).
 *
 * Implemented here rather than imported so the suite keeps working on a machine
 * with no `semver` installed; it reads the `||`-separated `>=`/`<` form the
 * manifest actually declares.
 */
function satisfiesRange(version, range) {
  const parse = (text) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(text.trim())
    if (match === null) return null
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      // A prerelease sorts below its release, so it compares as a lower tuple.
      pre: match[4] ?? null,
    }
  }

  const compare = (a, b) => {
    if (a.major !== b.major) return a.major < b.major ? -1 : 1
    if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
    if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
    if (a.pre === b.pre) return 0
    if (a.pre === null) return 1
    if (b.pre === null) return -1
    return a.pre < b.pre ? -1 : 1
  }

  const subject = parse(version)
  if (subject === null) return false

  return range.split('||').some(part => {
    const bounds = part.trim().split(/\s+/u).filter(Boolean)
    let ok = true
    for (const bound of bounds) {
      const operator = bound.startsWith('>=') ? '>=' : bound.startsWith('<') ? '<' : null
      if (operator === null) return false
      const edge = parse(bound.slice(operator.length))
      if (edge === null) return false
      const order = compare(subject, edge)
      if (operator === '>=' && order < 0) ok = false
      if (operator === '<' && order >= 0) ok = false
    }
    return ok
  })
}

if (failures.length > 0) {
  process.stdout.write(`\n${failures.length} failing, ${passed} passing\n`)
  process.exit(1)
}
process.stdout.write(`\n${passed} passing\n`)
