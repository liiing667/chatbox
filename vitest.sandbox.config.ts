import path from 'node:path'
import { defineConfig } from 'vitest/config'

const root = __dirname

export default defineConfig({
  root,
  test: {
    globals: true,
    environment: 'node',
    include: [
      path.join(root, 'packages/**/*.{test,spec}.ts'),
      path.join(root, 'src/**/*.{test,spec}.{ts,tsx}'),
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    silent: false,
    testTimeout: 20000,
    hookTimeout: 20000,
  },
  resolve: {
    alias: {
      '@': path.resolve(root, './src/renderer'),
      src: path.resolve(root, './src'),
      '@shared': path.resolve(root, './src/shared'),
    },
    extensions: ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json', '.cjs'],
  },
})
