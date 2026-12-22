import type { PreviewInstance } from 'nitro/builder'
import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { getRandomPort, waitForPort } from 'get-port-please'
import { proxyFetch } from 'httpxy'

const HOST = '127.0.0.1'
const EXIT_TIMEOUT = 5_000

/**
 * Runs the Cloudflare build in `wrangler dev` and proxies requests to it.
 */
export async function startWrangler(
  rootDir: string,
  wranglerBin: string,
  wranglerConfigPath: string,
): Promise<PreviewInstance> {
  if (!fs.existsSync(wranglerConfigPath))
    throw new Error(
      `The Cloudflare build wrote no \`${wranglerConfigPath}\`. Testing a Cloudflare production build needs \`cloudflare.deployConfig\` enabled.`,
    )

  const port = await getRandomPort(HOST)

  // `--config` points `wrangler` at the test build directly, since the deploy redirect is restored
  // right after the build. `--persist-to` keeps local state in the root, where the redirect kept it.
  // `--inspector-port 0` lets the OS assign a free port. `wrangler` checks that its default port is
  // free before it binds, so one of two simultaneous starts can fail.
  const child = spawn(
    process.execPath,
    [
      wranglerBin,
      'dev',
      '--config',
      wranglerConfigPath,
      '--persist-to',
      path.join(rootDir, '.wrangler/state'),
      '--ip',
      HOST,
      '--port',
      String(port),
      '--inspector-port',
      '0',
    ],
    {
      cwd: rootDir,
      stdio: 'inherit',
    },
  )
  const childExit = new Promise<void>((resolve) => child.once('exit', () => resolve()))

  try {
    await Promise.race([
      // Same retry budget as Nitro's `runPreviewCommand`.
      waitForPort(port, { host: HOST, retries: 20, delay: 500 }).catch((error) => {
        throw new Error(`\`wrangler dev\` didn't start listening on port ${port}.`, {
          cause: error,
        })
      }),
      childExit.then(() => {
        throw new Error('`wrangler dev` exited before it was ready.')
      }),
    ])
  } catch (error) {
    await stopChild(child, childExit)
    throw error
  }

  return {
    // httpxy reads the method, headers, and body from the request, but not its abort signal.
    fetch: (request) => proxyFetch({ host: HOST, port }, request, { signal: request.signal }),
    close: () => stopChild(child, childExit),
  }
}

async function stopChild(child: ChildProcess, childExit: Promise<void>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return

  child.kill('SIGTERM')
  const timeout = setTimeout(() => child.kill('SIGKILL'), EXIT_TIMEOUT)
  await childExit
  clearTimeout(timeout)
}
