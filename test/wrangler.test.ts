import * as path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { startWrangler } from '../src/wrangler'
import { createTempDir } from './utils'

const wranglerBin = path.resolve(
  import.meta.dirname,
  'cloudflare-app/node_modules/wrangler/bin/wrangler.js',
)

describe('startWrangler', () => {
  // Two simultaneous starts collide only sometimes without `--inspector-port 0`.
  it('serves four builds that start at the same time', { timeout: 30_000 }, async () => {
    const rootDirs = Array.from({ length: 4 }, () =>
      createTempDir({
        'worker.js': "export default { fetch: () => new Response('ok') }",
        'wrangler.json': JSON.stringify({
          name: 'worker',
          main: 'worker.js',
          compatibility_date: '2026-01-01',
        }),
      }),
    )

    const starts = rootDirs.map((rootDir) =>
      startWrangler(rootDir, wranglerBin, path.join(rootDir, 'wrangler.json')),
    )
    // Registered before the first `await`, so a failed start doesn't leave the others running.
    onTestFinished(async () => {
      const results = await Promise.allSettled(starts)
      await Promise.all(
        results.map((result) => result.status === 'fulfilled' && result.value.close()),
      )
    })

    const previews = await Promise.all(starts)
    const responses = await Promise.all(
      previews.map((preview) => preview.fetch(new Request('http://nitro.test/'))),
    )

    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200])
  })
})
