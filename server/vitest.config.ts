import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { environment: 'node', testTimeout: 30000, hookTimeout: 120000, fileParallelism: false },
});
