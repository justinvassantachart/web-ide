import { defineConfig, devices } from '@playwright/test'
import browserConfig from './playwright.config'

export default defineConfig({
  ...browserConfig,
  testMatch: ['overflow-scrolling.spec.ts', 'explorer-upload.spec.ts'],
  projects: [
    { name: 'chromium', use: devices['Desktop Chrome'] },
    { name: 'webkit', use: devices['Desktop Safari'] },
  ],
})
