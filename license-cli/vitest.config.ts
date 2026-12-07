import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text'],
      include: ['src/**'],
      // cli.ts é só a casca que liga os comandos ao processo; vendor/ é testado no repositório do app.
      exclude: ['src/**/*.test.ts', 'src/testing/**', 'src/vendor/**', 'src/cli.ts'],
      thresholds: { lines: 90, functions: 90, statements: 90, branches: 80 },
    },
  },
});
