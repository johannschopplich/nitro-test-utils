import type { NitroApp, NitroBuildInfo } from 'nitro/types'
import type { NitroTestContext } from './context'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import {
  build,
  copyPublicAssets,
  createDevServer,
  prepare,
  prerender,
  startPreview,
} from 'nitro/builder'
import { injectTestContext, NITRO_WELLKNOWN_DIR } from './context'

type NitroFetch = NitroApp['fetch']

const nitroGlobal = globalThis as typeof globalThis & {
  __nitro__?: Record<string, Pick<NitroApp, 'fetch' | 'hooks'> | undefined>
}

/**
 * Starts the Nitro app and registers its request dispatcher for `serverFetch` from `nitro`.
 *
 * @remarks
 * Development mode dispatches through the preset's dev runner. Production mode builds the app,
 * then loads `standard` and `node-server` builds in-process and runs Cloudflare builds in `wrangler dev`.
 */
export async function startServer(): Promise<NitroTestContext> {
  const ctx = injectTestContext()

  if (!ctx) {
    throw new Error('Nitro test context is not initialized.')
  }

  let fetch: NitroFetch

  if (ctx.isDev) {
    // Side-effect: wires `ctx.nitro.fetch` + the worker runner.
    ctx.devServer = createDevServer(ctx.nitro)

    await prepare(ctx.nitro)
    // A failed build fires `dev:error` instead of `dev:reload`.
    const ready = new Promise<void>((resolve, reject) => {
      ctx.nitro.hooks.hookOnce('dev:reload', () => resolve())
      ctx.nitro.hooks.hookOnce('dev:error', (error) => reject(error))
    })
    await build(ctx.nitro)
    await ready

    fetch = ctx.nitro.fetch.bind(ctx.nitro)
  } else {
    const { rootDir } = ctx.options
    const { wranglerBin } = ctx
    const outputDir = ctx.nitro.options.output.dir

    // A production build repoints Nitro's last-build pointer and, for Cloudflare, Wrangler's
    // deploy redirect at the test build; `nitro preview` or `wrangler deploy` would pick it up.
    const restoreLastBuild = snapshotFile(
      path.join(rootDir, NITRO_WELLKNOWN_DIR, 'last-build.json'),
    )
    const restoreWranglerRedirect = wranglerBin
      ? snapshotFile(path.join(rootDir, '.wrangler/deploy/config.json'))
      : undefined

    // Nitro's prerenderer loads `.env` and `.env.local` again, over the values from `.env.test`.
    const restoreEnv = snapshotEnv()
    const unhookPrerenderInit = ctx.nitro.hooks.hook('prerender:init', restoreEnv)

    try {
      await prepare(ctx.nitro)
      // Like `nitro build`: the Vite builder copies public assets and prerenders after it builds
      // the client.
      if (ctx.nitro.options.builder !== 'vite') {
        await copyPublicAssets(ctx.nitro)
        await prerender(ctx.nitro)
      }
      await build(ctx.nitro)
    } finally {
      unhookPrerenderInit()
      restoreEnv()
      restoreLastBuild()
      restoreWranglerRedirect?.()
    }

    if (wranglerBin) {
      // Not `startPreview`: it takes no Wrangler config or inspector port, and its `fetch` drops the
      // request's abort signal.
      // Imported on demand, so in-process presets never load `httpxy` and `get-port-please`.
      const { startWrangler } = await import('./wrangler')
      ctx.preview = await startWrangler(
        rootDir,
        wranglerBin,
        path.join(ctx.nitro.options.output.serverDir, 'wrangler.json'),
      )
    } else {
      // `startPreview` loads `.env.preview`, `.env.production`, and `.env` from `rootDir`;
      // the output directory has none of them.
      const preview = await startPreview({ rootDir: outputDir, outputDir })
      // The entry registered its app on import; it's replaced by the dispatcher below.
      const app = nitroGlobal.__nitro__?.default
      ctx.preview = {
        fetch: preview.fetch,
        // Nitro's `close()` of an in-process preview is a no-op, so plugins never release
        // resources like database pools.
        close: async () => {
          if (app?.hooks) await shutdownApp(app.hooks)
        },
      }
    }
    fetch = ctx.preview.fetch
  }

  nitroGlobal.__nitro__ = {
    ...nitroGlobal.__nitro__,
    default: { fetch },
  }

  if (ctx.isGlobal) {
    // eslint-disable-next-line no-console
    console.log('[nitro] Test app ready')
  }

  return ctx
}

/**
 * Releases the Nitro app and unregisters its `serverFetch` dispatcher.
 *
 * @remarks
 * Development mode cascades through `nitro.close()` to the worker runner and file watchers.
 * Production mode stops a Cloudflare build's `wrangler` and waits for it to exit. An in-process
 * build runs the app's `shutdown` and `close` hooks; its entry stays loaded until the test process
 * exits.
 */
export async function stopServer(): Promise<void> {
  const ctx = injectTestContext()

  if (nitroGlobal.__nitro__) delete nitroGlobal.__nitro__.default

  if (!ctx) return

  await ctx.preview?.close()
  ctx.preview = undefined
  try {
    await ctx.nitro.close()
  } finally {
    // A throwing `close` hook skips Nitro's own, so a dev server still starting its worker would
    // write the merged Wrangler config after its removal.
    await ctx.devServer?.close()
    if (ctx.isDev) removeMergedWranglerConfig(ctx.options.rootDir)
  }
}

function snapshotFile(filePath: string): () => void {
  const content = fs.existsSync(filePath) ? fs.readFileSync(filePath) : undefined

  return () => {
    if (content === undefined) fs.rmSync(filePath, { force: true })
    else fs.writeFileSync(filePath, content)
  }
}

/**
 * Calls the app's `shutdown` hooks, waits for the work they register, then calls its `close`
 * hooks, like Nitro's shutdown of a Node server. `startPreview` drops the srvx server, so a server
 * entry's `gracefulTimeout` is not honored.
 */
async function shutdownApp(hooks: NonNullable<NitroApp['hooks']>): Promise<void> {
  const timeout = (Number.parseInt(process.env.SERVER_SHUTDOWN_TIMEOUT || '') || 5) * 1000
  const controller = new AbortController()
  let pendingCount = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  await new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[nitro] Shutdown did not finish within ${timeout}ms.`)
      controller.abort()
      resolve()
    }, timeout)
    const waitUntil = (promise: Promise<unknown>) => {
      pendingCount++
      Promise.resolve(promise)
        .catch((error) => console.error('[nitro] Error while shutting down:', error))
        .finally(() => --pendingCount || resolve())
    }
    waitUntil(Promise.resolve(hooks.callHook('shutdown', { waitUntil, signal: controller.signal })))
  })
  clearTimeout(timer)

  try {
    await hooks.callHook('close')
  } catch (error) {
    console.error('[nitro] Error while calling `close` hooks:', error)
  }
}

/**
 * Nitro's dev server records its worker in this file for `nitro fetch` and `nitro task`. The
 * restore keeps a record a running `nitro dev` wrote after the test app's.
 */
export function snapshotDevBuildInfo(rootDir: string = process.cwd()): () => void {
  const filePath = path.resolve(rootDir, NITRO_WELLKNOWN_DIR, 'nitro.dev.json')
  const restore = snapshotFile(filePath)

  return () => {
    try {
      const { envName } = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<NitroBuildInfo>
      if (envName === 'test') restore()
    } catch {}
  }
}

/**
 * The file can hold secrets from `cloudflare.wrangler`. Nitro removes it only on close, and not when
 * a `close` hook throws or the first worker is still starting. A running `nitro dev` writes it again
 * for its next worker.
 */
export function removeMergedWranglerConfig(rootDir: string = process.cwd()): void {
  fs.rmSync(path.resolve(rootDir, '.nitro-wrangler.json'), { force: true })
}

export function snapshotEnv(): () => void {
  const env = { ...process.env }

  return () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in env)) delete process.env[key]
    }
    Object.assign(process.env, env)
  }
}
