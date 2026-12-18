import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, loadEnv } from 'vite';

const directories = [
  'App', 'assets', 'components', 'containers', 'hooks', 'models', 'pages',
  'props', 'services', 'store', 'styles', 'utils',
];

export default defineConfig(({ command, mode }) => {
  const production = command === 'build';
  const env = loadEnv(mode, process.cwd(), 'REACT_APP_');
  if (production && env.REACT_APP_AUTH_MODE?.trim() === 'local') {
    throw new Error('Local authentication is forbidden in production builds.');
  }
  const driftId = env.REACT_APP_DRIFT_ID?.trim();
  const clientEnv = { NODE_ENV: production ? 'production' : 'development' };
  for (const key of [
    'API_URL', 'AUTH_MODE', 'COGNITO_DOMAIN', 'COGNITO_CLIENT_ID',
    'COGNITO_REDIRECT_URI', 'LOG_ROCKET_ID', 'GOOGLE_API_KEY', 'MIXPANEL_TOKEN',
  ]) {
    clientEnv['REACT_APP_' + key] = env['REACT_APP_' + key] || '';
  }

  return {
    // Draft.js and React Floater read the browser global through the Node name.
    define: { global: 'globalThis', 'process.env': JSON.stringify(clientEnv) },
    resolve: {
      alias: Object.fromEntries(directories.map(name => [name, resolve('src', name)])),
    },
    server: {
      host: process.env.HOST || 'localhost',
      port: Number(process.env.PORT || 3000),
      strictPort: true,
    },
    build: {
      outDir: 'build',
      assetsDir: 'static',
      rollupOptions: { output: { assetFileNames: 'static/[name].[hash][extname]' } },
    },
    plugins: [{
      name: 'optional-drift',
      apply: 'build',
      transformIndexHtml() {
        if (!driftId) return [];
        if (!/^[a-zA-Z0-9_-]+$/.test(driftId)) throw new Error('Invalid Drift ID');
        const snippet = readFileSync(new URL('./scripts/drift.js', import.meta.url), 'utf8');
        return [{ tag: 'script', children: snippet + '\ndrift.load(' + JSON.stringify(driftId) + ');' }];
      },
    }],
  };
});
