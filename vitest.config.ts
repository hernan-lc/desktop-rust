import { defineConfig } from 'vitest/config'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { availableParallelism, totalmem } from 'node:os'

// Do not load the application Vite config: it aliases Node modules for the webview.

Object.assign(
  process.env,
  parseEnv(readFileSync(new URL('.test.env', import.meta.url), 'utf8'))
)

// Tests start a real Rust backend on Linux (see app/test/vitest-setup.ts); a
// loaded machine can take a few seconds for a Git round trip through it.
const rustBackendDefault = process.platform === 'linux'
if (process.env.DESKTOP_TEST_RUST_BACKEND === undefined && rustBackendDefault) {
  process.env.DESKTOP_TEST_RUST_BACKEND = '1'
}

// A Vitest worker, its Rust server and the Git children it starts fit
// comfortably in 2 GiB. Use the smaller of that memory allowance and the
// available CPUs, capped so very large machines do not overschedule the suite.
const memoryLimitedWorkers = Math.max(
  2,
  Math.floor(totalmem() / (2 * 1024 ** 3))
)
const defaultMaxWorkers = Math.max(
  2,
  Math.min(8, availableParallelism(), memoryLimitedWorkers)
)
const configuredMaxWorkers = process.env.DESKTOP_TEST_MAX_WORKERS
if (
  configuredMaxWorkers !== undefined &&
  (!/^\d+$/.test(configuredMaxWorkers) || Number(configuredMaxWorkers) < 1)
) {
  throw new Error('DESKTOP_TEST_MAX_WORKERS must be a positive integer')
}

export default defineConfig({
  test: {
    include: [
      'app/test/unit/**/*-test.{ts,tsx,js,jsx,mts,mjs}',
      'app/test/unit/**/*.test.{ts,tsx,js,jsx,mts,mjs}',
      'script/**/*-test.{ts,tsx,js,jsx,mts,mjs}',
      'script/**/*.test.{ts,tsx,js,jsx,mts,mjs}',
      'rust/tests/**/*-test.{ts,tsx,js,jsx,mts,mjs}',
      'rust/tests/**/*.test.{ts,tsx,js,jsx,mts,mjs}',
      'oxlint-rules/tests/**/*-test.{ts,tsx,js,jsx,mts,mjs}',
      'oxlint-rules/tests/**/*.test.{ts,tsx,js,jsx,mts,mjs}',
    ],
    maxWorkers:
      configuredMaxWorkers === undefined
        ? defaultMaxWorkers
        : Number(configuredMaxWorkers),
    testTimeout: 15_000,
    hookTimeout: 60_000,
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost/' } },
    setupFiles: ['./app/test/vitest-setup.ts'],
    // react-confetti imports `react/jsx-runtime` without an extension; Node's
    // ESM resolver rejects that for React 16 (no `exports` map), Vite does not.
    server: { deps: { inline: ['react-confetti'] } },
  },
})
