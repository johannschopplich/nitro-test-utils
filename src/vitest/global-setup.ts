import type { TestProject } from 'vitest/node'
import type { ResolvedNitroTestConfig } from '../config'
import { removeMergedWranglerConfig, snapshotDevBuildInfo } from '../server'

type GlobalSetupContextWithNitro = TestProject & {
  config: { nitro: ResolvedNitroTestConfig }
}

declare module 'vitest' {
  export interface ProvidedContext {
    nitroTestConfig?: ResolvedNitroTestConfig
  }
}

/**
 * Runs in the main Vitest process and forwards the resolved test config to the worker
 * via `provide`/`inject`. The Nitro app itself is initialized in `worker-setup.ts`.
 */
async function globalSetup(
  project: GlobalSetupContextWithNitro,
): Promise<(() => void) | undefined> {
  const { global } = project.config.nitro
  if (!global) return

  project.provide('nitroTestConfig', project.config.nitro)

  const restoreDevBuildInfo = snapshotDevBuildInfo(global.rootDir)

  // Vitest ends the worker without stopping the global app.
  const cleanUp = () => {
    restoreDevBuildInfo()
    if (global.mode !== 'production') removeMergedWranglerConfig(global.rootDir)
  }

  let isClosed = false
  // The worker can still write while the returned teardown runs, so `onClose` cleans up again.
  project.vitest.onClose(async () => {
    // Vitest keeps the handler when a config change restarts it, and the snapshot is outdated then.
    if (isClosed) return
    isClosed = true
    cleanUp()
  })

  // Vitest can exit without calling `onClose` when a worker hangs as watch mode ends.
  return cleanUp
}

export default globalSetup
