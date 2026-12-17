import type { Hono } from 'hono';
import { authenticateRequest, methodNotAllowed } from '../http.ts';
import type { AuthVerifier } from '../ports.ts';

export interface AuthRouteDeps {
  authVerifier: AuthVerifier;
}

export function registerAuthRoutes(app: Hono, deps: AuthRouteDeps): void {
  app.get('/api/me', async (c) => {
    const auth = await authenticateRequest(c, deps.authVerifier);
    if (!auth.ok) {
      return auth.response;
    }
    return c.json({ user: auth.user }, 200);
  });

  app.all('/api/me', (c) => methodNotAllowed(c, 'GET, OPTIONS'));
}
