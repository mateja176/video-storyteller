// @hidden

export type AuthMode = 'cognito' | 'local';

export interface Env {
  apiUrl: string;
  authMode: AuthMode;
  cognitoDomain: string;
  cognitoClientId: string;
  cognitoRedirectUri: string;
  stripePub: string;
  disqusShortname: string;
  logRocketId: string;
  googleApiKey: string;
  mixpanelToken: string;
}

const stripTrailingSlashes = (value: string): string =>
  value.replace(/\/+$/, '');

export const resolveEnv = (
  rawEnv: { [key: string]: string | undefined } = process.env,
): Env => {
  const nodeEnv = rawEnv.NODE_ENV || 'development';
  const rawAuthMode = (rawEnv.REACT_APP_AUTH_MODE || 'cognito').trim();

  if (rawAuthMode !== 'cognito' && rawAuthMode !== 'local') {
    throw new Error(
      `Unsupported REACT_APP_AUTH_MODE "${rawAuthMode}". Expected "cognito" or "local".`,
    );
  }

  if (nodeEnv === 'production' && rawAuthMode === 'local') {
    throw new Error(
      'REACT_APP_AUTH_MODE="local" is forbidden in production builds.',
    );
  }

  return {
    apiUrl: stripTrailingSlashes((rawEnv.REACT_APP_API_URL || '').trim()),
    authMode: rawAuthMode,
    cognitoDomain: stripTrailingSlashes(
      (rawEnv.REACT_APP_COGNITO_DOMAIN || '').trim(),
    ),
    cognitoClientId: (rawEnv.REACT_APP_COGNITO_CLIENT_ID || '').trim(),
    cognitoRedirectUri: (rawEnv.REACT_APP_COGNITO_REDIRECT_URI || '').trim(),
    stripePub: (rawEnv.REACT_APP_STRIPE_PUB || '').trim(),
    disqusShortname: (rawEnv.REACT_APP_DISQUS_SHORTNAME || '').trim(),
    logRocketId: (rawEnv.REACT_APP_LOG_ROCKET_ID || '').trim(),
    googleApiKey: (rawEnv.REACT_APP_GOOGLE_API_KEY || '').trim(),
    mixpanelToken: (rawEnv.REACT_APP_MIXPANEL_TOKEN || '').trim(),
  };
};

export const env: Env = resolveEnv();
