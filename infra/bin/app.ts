#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import {
  DeployStage,
  VideoStorytellerStack,
} from '../lib/video-storyteller-stack';

function readOptionalContext(app: cdk.App, key: string): string | undefined {
  const value = app.node.tryGetContext(key);
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseStage(raw: string | undefined): DeployStage {
  if (!raw || raw === 'dev') {
    return 'dev';
  }
  if (raw === 'prod') {
    return 'prod';
  }
  throw new Error(`Unsupported CDK context stage "${raw}". Expected "dev" or "prod".`);
}

function parseExtraCorsOrigins(raw: string | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : undefined;
}

const app = new cdk.App();

const stage = parseStage(readOptionalContext(app, 'stage'));
const googleOAuthSecretArn = readOptionalContext(app, 'googleOAuthSecretArn');
const customDomainName = readOptionalContext(app, 'customDomainName');
const cognitoDomainPrefix = readOptionalContext(app, 'cognitoDomainPrefix');
const apiEntry = readOptionalContext(app, 'apiEntry');
const extraCorsOrigins = parseExtraCorsOrigins(
  readOptionalContext(app, 'extraCorsOrigins'),
);

const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION;
const env = account && region ? { account, region } : undefined;

new VideoStorytellerStack(app, `VideoStoryteller-${stage}`, {
  stage,
  description: `Video Storyteller AWS serverless infrastructure (${stage})`,
  googleOAuthSecretArn,
  openAiSecretArn: readOptionalContext(app,'openAiSecretArn'),
  dailyUserLimit: Number(readOptionalContext(app,'dailyUserLimit')),
  dailyBudgetCents: Number(readOptionalContext(app,'dailyBudgetCents')),
  maxCostCents: Number(readOptionalContext(app,'maxCostCents')),
  customDomainName,
  cognitoDomainPrefix,
  apiEntry,
  extraCorsOrigins,
  env,
});
