import { defineConfig } from 'vitest/config'
import path from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
      '@': path.resolve(__dirname, 'src/renderer'),
    },
  },
  test: {
    include: ['src/main/conversation-export/**/*.test.ts'],
    environment: 'node',
    pool: 'threads',
  },
})
