import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { serverFetch } from 'nitro'
import { getBuildInfo } from 'nitro/builder'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { $serverFetch } from '../src'
import { clearTestContext, createTestContext, injectTestContext } from '../src/context'
import { snapshotDevBuildInfo, startServer, stopServer } from '../src/server'
import globalSetup from '../src/vitest/global-setup'
import {
  createGlobalAppFixture,
  createTempApp,
  createTempDir,
  createWranglerEnvApp,
  packageDir,
  runVitest,
} from './utils'

const rootDir = path.resolve(import.meta.dirname, 'production-app')
const cloudflareRootDir = path.resolve(import.meta.dirname, 'cloudflare-app')
const testGlobal = globalThis as typeof globalThis & {
  __closedNitroApps__?: number
  __nitroShutdownSteps__?: string[]
}

afterEach(async () => {
  await stopServer()
  clearTestContext()
  vi.unstubAllEnvs()
})

describe('server lifecycle', () => {
  it('unregisters the serverFetch dispatcher on stop', async () => {
    await createTestContext({ rootDir, mode: 'production' })
    await startServer()

    const response = await serverFetch('/')
    expect(response.status).toBe(200)

    await stopServer()

    await expect(serverFetch('/')).rejects.toThrow('Nitro instance is not available.')
  })

  it('rejects when the dev build fails', async () => {
    const brokenRootDir = createTempApp({ 'routes/index.ts': 'export default (' })

    await createTestContext({ rootDir: brokenRootDir })

    await expect(startServer()).rejects.toThrow()
  })

  it('lets the shell environment override .env.test', async () => {
    const envRootDir = createTempApp({
      '.env.test': 'NITRO_TEST_UTILS_SOURCE=dotenv',
      'routes/index.ts': 'export default () => ({ source: process.env.NITRO_TEST_UTILS_SOURCE })',
    })
    vi.stubEnv('NITRO_TEST_UTILS_SOURCE', 'shell')

    await createTestContext({ rootDir: envRootDir, mode: 'production' })
    await startServer()

    const { data } = await $serverFetch('/')
    expect(data).toEqual({ source: 'shell' })
  })

  it('keeps .env.test over .env in a prerendered route', async () => {
    const envRootDir = createTempApp({
      'nitro.config.ts': "export default { serverDir: '.', prerender: { routes: ['/static'] } }",
      '.env': 'NITRO_TEST_UTILS_FILE=.env',
      '.env.test': 'NITRO_TEST_UTILS_FILE=.env.test',
      'routes/static.ts': 'export default () => ({ file: process.env.NITRO_TEST_UTILS_FILE })',
    })
    // Unstubbing removes the value Nitro loads from the `.env` files.
    vi.stubEnv('NITRO_TEST_UTILS_FILE', undefined)

    await createTestContext({ rootDir: envRootDir, mode: 'production' })
    await startServer()

    const { data } = await $serverFetch('/static', { responseType: 'json' })
    expect(data).toEqual({ file: '.env.test' })
  })

  it('keeps .env.test over .env in a prerendered route of a Vite build', async () => {
    const envRootDir = createTempApp({
      'nitro.config.ts':
        "export default { serverDir: '.', builder: 'vite', prerender: { routes: ['/static'] } }",
      '.env': 'NITRO_TEST_UTILS_FILE=.env',
      '.env.test': 'NITRO_TEST_UTILS_FILE=.env.test',
      'routes/static.ts': 'export default () => ({ file: process.env.NITRO_TEST_UTILS_FILE })',
    })
    vi.stubEnv('NITRO_TEST_UTILS_FILE', undefined)

    await createTestContext({ rootDir: envRootDir, mode: 'production' })
    await startServer()

    const { data } = await $serverFetch('/static', { responseType: 'json' })
    expect(data).toEqual({ file: '.env.test' })
  })

  it('prerenders a Vite build once', async () => {
    const viteRootDir = createTempApp({
      'nitro.config.ts':
        "export default { serverDir: '.', builder: 'vite', prerender: { routes: ['/static'] } }",
      'routes/static.ts': "export default () => 'static'",
    })
    const onPrerenderInit = vi.fn()

    await createTestContext({ rootDir: viteRootDir, mode: 'production' })
    injectTestContext()!.nitro.hooks.hook('prerender:init', onPrerenderInit)
    await startServer()

    expect(onPrerenderInit).toHaveBeenCalledOnce()
  })

  it("runs development mode with the preset option over the Nitro config's", async () => {
    onTestFinished(snapshotDevBuildInfo(cloudflareRootDir))
    await createTestContext({ rootDir: cloudflareRootDir, preset: 'nitro-dev' })
    await startServer()

    const { data } = await $serverFetch('/api/preset')
    expect(data).toEqual({ preset: 'nitro-dev' })
  })

  it('leaves the dev bundle of a running nitro dev untouched', async () => {
    const appRootDir = createTempApp({ 'routes/index.ts': "export default () => 'ok'" })
    const nitroDevEntry = path.join(appRootDir, 'node_modules/.nitro/dev/index.mjs')
    fs.mkdirSync(path.dirname(nitroDevEntry), { recursive: true })
    fs.writeFileSync(nitroDevEntry, '// nitro dev')

    await createTestContext({ rootDir: appRootDir })
    await startServer()

    expect(fs.readFileSync(nitroDevEntry, 'utf8')).toBe('// nitro dev')
  })

  it(
    'restores the dev build info of a running nitro dev once a global development run ends',
    { timeout: 30_000 },
    async () => {
      const appRootDir = createTempApp({ 'routes/index.ts': "export default () => 'ok'" })
      const devBuildInfoPath = path.join(appRootDir, 'node_modules/.nitro/nitro.dev.json')
      const content = '{"dev":{"pid":99999}}'
      fs.mkdirSync(path.dirname(devBuildInfoPath), { recursive: true })
      fs.writeFileSync(devBuildInfoPath, content)
      const fixtureDir = createGlobalAppFixture(
        appRootDir,
        [
          `import { expect, it } from 'vitest'`,
          `import { $serverFetch } from ${JSON.stringify(path.join(packageDir, 'src/index.ts'))}`,
          `it('serves the global app', async () => {`,
          `  const { data } = await $serverFetch('/')`,
          `  expect(data).toBe('ok')`,
          `})`,
        ].join('\n'),
      )

      const { statusByTitle } = await runVitest(fixtureDir)

      expect(statusByTitle).toEqual({ 'serves the global app': 'passed' })
      expect(fs.readFileSync(devBuildInfoPath, 'utf8')).toBe(content)
    },
  )

  it(
    'restores nitro.dev.json and removes .nitro-wrangler.json after the worker of a global development run has exited',
    { timeout: 30_000 },
    async () => {
      const appRootDir = createTempApp({ 'routes/index.ts': "export default () => 'ok'" })
      const devBuildInfoPath = path.join(appRootDir, 'node_modules/.nitro/nitro.dev.json')
      const mergedConfigPath = path.join(appRootDir, '.nitro-wrangler.json')
      const stopMarkerPath = path.join(appRootDir, 'stopped')
      const content = '{"dev":{"pid":99999}}'
      fs.mkdirSync(path.dirname(devBuildInfoPath), { recursive: true })
      fs.writeFileSync(devBuildInfoPath, content)
      const fixtureDir = createGlobalAppFixture(
        appRootDir,
        [
          `import * as fs from 'node:fs'`,
          `import { it } from 'vitest'`,
          `it('delays the exit of the worker', () => {`,
          `  process.once('SIGTERM', () => setTimeout(() => {`,
          `    fs.writeFileSync(${JSON.stringify(devBuildInfoPath)}, '{"envName":"test"}')`,
          `    fs.writeFileSync(${JSON.stringify(mergedConfigPath)}, '{}')`,
          `    fs.writeFileSync(${JSON.stringify(stopMarkerPath)}, '')`,
          `    process.exit()`,
          // Vitest kills a worker that has not exited 500 ms after the signal.
          `  }, 200))`,
          `})`,
        ].join('\n'),
      )

      const { statusByTitle } = await runVitest(fixtureDir)

      expect(statusByTitle).toEqual({ 'delays the exit of the worker': 'passed' })
      expect(fs.existsSync(stopMarkerPath)).toBe(true)
      expect(fs.readFileSync(devBuildInfoPath, 'utf8')).toBe(content)
      expect(fs.existsSync(mergedConfigPath)).toBe(false)
    },
  )

  it(
    'removes .nitro-wrangler.json once a global development run ends',
    { timeout: 30_000 },
    async () => {
      const appRootDir = createWranglerEnvApp()
      const mergedConfigPath = path.join(appRootDir, '.nitro-wrangler.json')
      // Left behind by a crashed run.
      fs.writeFileSync(mergedConfigPath, '{}')
      const fixtureDir = createGlobalAppFixture(
        appRootDir,
        [
          `import * as fs from 'node:fs'`,
          `import { expect, it } from 'vitest'`,
          `import { $serverFetch } from ${JSON.stringify(path.join(packageDir, 'src/index.ts'))}`,
          `it('Nitro writes the inline vars to .nitro-wrangler.json', async () => {`,
          `  await $serverFetch('/')`,
          `  expect(fs.readFileSync(${JSON.stringify(mergedConfigPath)}, 'utf8')).toContain('inline')`,
          `})`,
        ].join('\n'),
      )

      const { statusByTitle } = await runVitest(fixtureDir)

      expect(statusByTitle).toEqual({
        'Nitro writes the inline vars to .nitro-wrangler.json': 'passed',
      })
      expect(fs.existsSync(mergedConfigPath)).toBe(false)
    },
  )

  it('globalSetup restores the nitro.dev.json of the latest start when Vitest closes after a restart', async () => {
    const { project, devBuildInfoPath, closeHandlers } = createGlobalSetupProject()
    const close = async () => {
      for (const handler of closeHandlers) await handler()
    }

    fs.writeFileSync(devBuildInfoPath, '{"dev":{"pid":1}}')
    await globalSetup(project)
    await close()
    fs.writeFileSync(devBuildInfoPath, '{"dev":{"pid":2}}')
    await globalSetup(project)
    fs.writeFileSync(devBuildInfoPath, '{"envName":"test"}')
    await close()

    expect(fs.readFileSync(devBuildInfoPath, 'utf8')).toBe('{"dev":{"pid":2}}')
  })

  it('globalSetup removes .nitro-wrangler.json when Vitest exits before calling onClose', async () => {
    const { project, appRootDir } = createGlobalSetupProject()
    const mergedConfigPath = path.join(appRootDir, '.nitro-wrangler.json')
    const teardown = await globalSetup(project)
    fs.writeFileSync(mergedConfigPath, '{}')

    teardown!()

    expect(fs.existsSync(mergedConfigPath)).toBe(false)
  })

  it('globalSetup rejects from onClose when the cleanup throws', async () => {
    const { project, appRootDir, closeHandlers } = createGlobalSetupProject()
    fs.mkdirSync(path.join(appRootDir, '.nitro-wrangler.json'))

    await globalSetup(project)

    await expect(closeHandlers[0]!()).rejects.toThrow('.nitro-wrangler.json')
  })

  it('stopServer calls the close hooks of a development app', async () => {
    const appRootDir = createTempApp({ 'routes/index.ts': "export default () => 'ok'" })
    await createTestContext({ rootDir: appRootDir })
    await startServer()
    const onClose = vi.fn()
    injectTestContext()!.nitro.hooks.hook('close', onClose)

    await stopServer()

    expect(onClose).toHaveBeenCalledOnce()
  })

  it("runs the app's close hooks when an in-process production build stops", async () => {
    await createTestContext({ rootDir, mode: 'production' })
    await startServer()
    const closedAppCount = testGlobal.__closedNitroApps__ ?? 0

    await stopServer()

    expect(testGlobal.__closedNitroApps__).toBe(closedAppCount + 1)
  })

  it('waits for the shutdown work of an in-process production build before its close hooks', async () => {
    const appRootDir = createTempApp({
      'plugins/shutdown.ts': `export default (nitroApp) => {
  globalThis.__nitroShutdownSteps__ = []
  nitroApp.hooks.hook('shutdown', ({ waitUntil }) => {
    waitUntil(new Promise((resolve) => setTimeout(resolve, 10)).then(() => globalThis.__nitroShutdownSteps__.push('shutdown')))
  })
  nitroApp.hooks.hook('close', () => globalThis.__nitroShutdownSteps__.push('close'))
}`,
      'routes/index.ts': "export default () => 'ok'",
    })
    onTestFinished(() => {
      delete testGlobal.__nitroShutdownSteps__
    })
    await createTestContext({ rootDir: appRootDir, mode: 'production' })
    await startServer()

    await stopServer()

    expect(testGlobal.__nitroShutdownSteps__).toEqual(['shutdown', 'close'])
  })

  it('stops an in-process production build whose shutdown work outlasts SERVER_SHUTDOWN_TIMEOUT', async () => {
    const appRootDir = createTempApp({
      'plugins/shutdown.ts': `export default (nitroApp) => {
  globalThis.__nitroShutdownSteps__ = []
  nitroApp.hooks.hook('shutdown', ({ waitUntil, signal }) => {
    signal.addEventListener('abort', () => globalThis.__nitroShutdownSteps__.push('abort'))
    waitUntil(new Promise(() => {}))
  })
  nitroApp.hooks.hook('close', () => globalThis.__nitroShutdownSteps__.push('close'))
}`,
      'routes/index.ts': "export default () => 'ok'",
    })
    onTestFinished(() => {
      delete testGlobal.__nitroShutdownSteps__
    })
    vi.stubEnv('SERVER_SHUTDOWN_TIMEOUT', '1')
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => consoleWarn.mockRestore())
    await createTestContext({ rootDir: appRootDir, mode: 'production' })
    await startServer()

    await stopServer()

    expect(testGlobal.__nitroShutdownSteps__).toEqual(['abort', 'close'])
    expect(consoleWarn).toHaveBeenCalledWith('[nitro] Shutdown did not finish within 1000ms.')
  })

  it('stops an in-process production build whose close hook throws', async () => {
    await createTestContext({ rootDir, mode: 'production' })
    await startServer()
    vi.stubEnv('NITRO_TEST_UTILS_FAIL_CLOSE', 'true')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => consoleError.mockRestore())

    await expect(stopServer()).resolves.toBeUndefined()
    expect(consoleError).toHaveBeenCalledWith(
      '[nitro] Error while calling `close` hooks:',
      expect.any(Error),
    )
  })

  it('serves node-server again on a second start in the same worker', async () => {
    for (let index = 0; index < 2; index++) {
      await createTestContext({ rootDir, mode: 'production', preset: 'node-server' })
      await startServer()

      const { data } = await $serverFetch('/preset')
      expect(data).toEqual({ preset: 'node-server' })

      await stopServer()
    }
  })

  it('keeps .env.production out of the app', async () => {
    await createTestContext({ rootDir, mode: 'production' })
    await startServer()

    const { data } = await $serverFetch('/dotenv')
    expect(data).toEqual({ productionOnly: null })
  })

  it('restores the last-build pointer after a production build', async () => {
    const lastBuildPath = path.join(rootDir, 'node_modules/.nitro/last-build.json')
    const content = '{"outputDir":"../../.output"}'
    onTestFinished(() => fs.rmSync(lastBuildPath, { force: true }))
    fs.mkdirSync(path.dirname(lastBuildPath), { recursive: true })
    fs.writeFileSync(lastBuildPath, content)

    await createTestContext({ rootDir, mode: 'production' })
    await startServer()

    expect(fs.readFileSync(lastBuildPath, 'utf8')).toBe(content)
  })

  it('keeps nitro preview off the test build', async () => {
    fs.rmSync(path.join(rootDir, 'node_modules/.nitro/last-build.json'), { force: true })

    await createTestContext({ rootDir, mode: 'production' })
    await startServer()

    const { outputDir } = await getBuildInfo({ rootDir })
    expect(outputDir).not.toBe(path.resolve(injectTestContext()!.nitro.options.output.dir))
  })

  it('stops wrangler before stopServer resolves', async () => {
    await createTestContext({
      rootDir: cloudflareRootDir,
      mode: 'production',
      preset: 'cloudflare-module',
    })
    await startServer()
    const previewFetch = injectTestContext()!.preview!.fetch

    const response = await previewFetch(new Request('http://nitro.test/api/bindings'))
    expect(response.status).toBe(200)

    await stopServer()

    await expect(previewFetch(new Request('http://nitro.test/api/bindings'))).rejects.toThrow(
      'ECONNREFUSED',
    )
  })

  it('keeps the wrangler state of a relative rootDir in the Nitro project', async () => {
    const relativeRootDir = path.relative(process.cwd(), cloudflareRootDir)
    const nestedStateDir = path.join(cloudflareRootDir, relativeRootDir, '.wrangler/state')
    onTestFinished(() => fs.rmSync(nestedStateDir, { recursive: true, force: true }))

    await createTestContext({
      rootDir: relativeRootDir,
      mode: 'production',
      preset: 'cloudflare-module',
    })
    await startServer()
    const { status } = await $serverFetch('/api/kv', {
      method: 'POST',
      body: { key: 'relative-root-key', value: 'stored' },
    })

    expect(status).toBe(200)
    expect(fs.existsSync(nestedStateDir)).toBe(false)
  })

  it('restores the wrangler deploy redirect before serving the test build', async () => {
    const redirectPath = path.join(cloudflareRootDir, '.wrangler/deploy/config.json')
    onTestFinished(() => fs.rmSync(redirectPath, { force: true }))

    fs.mkdirSync(path.dirname(redirectPath), { recursive: true })
    fs.writeFileSync(redirectPath, '{"configPath":"../../dist/server/wrangler.json"}')

    await createTestContext({
      rootDir: cloudflareRootDir,
      mode: 'production',
      preset: 'cloudflare-module',
    })
    await startServer()

    expect(fs.readFileSync(redirectPath, 'utf8')).toBe(
      '{"configPath":"../../dist/server/wrangler.json"}',
    )
    const { status } = await $serverFetch('/api/bindings')
    expect(status).toBe(200)
  })
})

describe('createTestContext', () => {
  it.each([
    'node-middleware',
    'nodeMiddleware',
    'aws-lambda',
    'cloudflare-pages',
    'cloudflare-durable',
  ])('rejects the %s preset in production mode', async (preset) => {
    await expect(createTestContext({ rootDir, mode: 'production', preset })).rejects.toThrow(
      'Production mode supports the "standard", "node-server", and "cloudflare-module" presets',
    )
  })

  it('rejects a Cloudflare production build without wrangler installed', async () => {
    await expect(
      createTestContext({ rootDir, mode: 'production', preset: 'cloudflare-module' }),
    ).rejects.toThrow("Couldn't resolve `wrangler` from")
  })

  it('rejects Cloudflare presets in global production mode', async () => {
    await expect(
      createTestContext({
        rootDir: cloudflareRootDir,
        mode: 'production',
        preset: 'cloudflare-module',
        isGlobal: true,
      }),
    ).rejects.toThrow('Global production mode does not support Cloudflare presets')
  })
})

function createGlobalSetupProject() {
  const appRootDir = createTempDir({ 'node_modules/.nitro/nitro.dev.json': '{}' })
  const closeHandlers: (() => unknown)[] = []
  const project = {
    config: { nitro: { global: { rootDir: appRootDir } } },
    provide() {},
    vitest: { onClose: (handler: () => unknown) => closeHandlers.push(handler) },
  } as unknown as Parameters<typeof globalSetup>[0]

  return {
    project,
    appRootDir,
    devBuildInfoPath: path.join(appRootDir, 'node_modules/.nitro/nitro.dev.json'),
    closeHandlers,
  }
}
