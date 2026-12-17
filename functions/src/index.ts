import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { defineSecret } from 'firebase-functions/params';
import { onRequest } from 'firebase-functions/v2/https';
import {
  createClosedTokenHandler,
  createIconfinderSearchHandler,
  parseAllowedOrigins,
} from './iconfinderProxy';

const iconfinderClientId = defineSecret('ICONFINDER_CLIENT_ID');
const iconfinderClientSecret = defineSecret('ICONFINDER_CLIENT_SECRET');

function ensureAdminApp(): void {
  if (getApps().length === 0) {
    initializeApp();
  }
}

function readSecret(readBound: () => string, envValue: string | undefined): string {
  try {
    const bound = readBound();
    if (bound) {
      return bound;
    }
  } catch {
    // defineSecret().value() throws when the secret is not mounted.
  }
  return envValue || '';
}

const searchHandler = createIconfinderSearchHandler({
  verifyIdToken: async (idToken: string) => {
    ensureAdminApp();
    const decoded = await getAuth().verifyIdToken(idToken);
    return { uid: decoded.uid };
  },
  getCredentials: () => {
    const clientId = readSecret(
      () => iconfinderClientId.value(),
      process.env.ICONFINDER_CLIENT_ID,
    );
    const clientSecret = readSecret(
      () => iconfinderClientSecret.value(),
      process.env.ICONFINDER_CLIENT_SECRET,
    );
    if (!clientId || !clientSecret) {
      return null;
    }
    return { clientId, clientSecret };
  },
  allowedOrigins: parseAllowedOrigins(process.env.ICONFINDER_ALLOWED_ORIGINS),
});

const closedTokenHandler = createClosedTokenHandler();

export const iconfinderSearch = onRequest(
  {
    secrets: [iconfinderClientId, iconfinderClientSecret],
    timeoutSeconds: 60,
    maxInstances: 10,
    invoker: 'public',
    cors: false,
  },
  async (req, res) => {
    await searchHandler(req, res);
  },
);

export const iconfinderToken = onRequest(
  {
    timeoutSeconds: 10,
    maxInstances: 5,
  },
  (req, res) => {
    closedTokenHandler(req, res);
  },
);
