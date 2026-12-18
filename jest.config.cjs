const { join } = require('node:path');

process.loadEnvFile(join(__dirname, '.env.test'));

module.exports = {
  roots: ['<rootDir>/src'],
  modulePaths: ['<rootDir>/src'],
  testEnvironment: 'jsdom',
  // The playback model captures cancelled callbacks through Jest mock timers.
  fakeTimers: { legacyFakeTimers: true },
  setupFilesAfterEnv: ['<rootDir>/src/setupTests.ts'],
  transform: {
    '^.+\\.[jt]sx?$': [
      'babel-jest',
      {
        presets: [
          ['@babel/preset-env', { targets: { node: 'current' } }],
          ['@babel/preset-react', { runtime: 'classic' }],
          '@babel/preset-typescript',
        ],
      },
    ],
  },
  moduleNameMapper: {
    '\\.(css|svg|png|jpe?g)$': '<rootDir>/scripts/test-asset.cjs',
  },
};
