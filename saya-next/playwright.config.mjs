import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.mjs',
  workers: 1,
  timeout: 45000,
  use: {
    browserName: 'chromium', trace: 'retain-on-failure',
    launchOptions: { executablePath: process.env.SAYA_LAB_CHROMIUM },
  },
});
