import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globalSetup: ['test/shared/setup.ts'],
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
})
