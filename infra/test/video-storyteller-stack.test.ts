import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import * as vm from 'node:vm';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import {
  VideoStorytellerStack,
  VideoStorytellerStackProps,
} from '../lib/video-storyteller-stack';

const TEST_STUB_CODE = lambda.Code.fromInline(
  'exports.handler = async () => ({ statusCode: 200, body: "ok" });',
);

const SAMPLE_GOOGLE_SECRET_ARN =
  'arn:aws:secretsmanager:us-east-1:111122223333:secret:video-storyteller/prod/google-oauth-AbCdEf';
const SAMPLE_ICONFINDER_SECRET_ARN =
  'arn:aws:secretsmanager:us-east-1:111122223333:secret:video-storyteller/prod/iconfinder-ZyXwVu';

function synthStack(
  overrides: Partial<VideoStorytellerStackProps> & { stage: 'dev' | 'prod' },
): { stack: VideoStorytellerStack; template: Template; json: Record<string, unknown> } {
  const app = new cdk.App();
  const stack = new VideoStorytellerStack(
    app,
    `VideoStorytellerTest-${overrides.stage}`,
    {
      apiCode: TEST_STUB_CODE,
      ...overrides,
    },
  );
  const template = Template.fromStack(stack);
  return {
    stack,
    template,
    json: template.toJSON() as Record<string, unknown>,
  };
}

interface CfnResource {
  Type: string;
  Properties?: Record<string, unknown>;
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
  DependsOn?: string | string[];
}

function getResources(json: Record<string, unknown>): Record<string, CfnResource> {
  return (json.Resources as Record<string, CfnResource>) ?? {};
}

function findLogicalIdByPathPrefix(
  json: Record<string, unknown>,
  resourceType: string,
  idPrefix: string,
): string {
  const entries = Object.entries(getResources(json)).filter(
    ([logicalId, res]) =>
      res.Type === resourceType && logicalId.startsWith(idPrefix),
  );
  assert.equal(
    entries.length,
    1,
    `Expected exactly 1 ${resourceType} starting with "${idPrefix}", found ${entries.length}`,
  );
  return entries[0][0];
}

function toArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function stringifyResource(resource: unknown): string {
  if (typeof resource === 'string') {
    return resource;
  }
  if (resource && typeof resource === 'object') {
    const obj = resource as Record<string, unknown>;
    if (typeof obj.Ref === 'string') {
      return `\${Ref:${obj.Ref}}`;
    }
    if (Array.isArray(obj['Fn::GetAtt']) && obj['Fn::GetAtt'].length === 2) {
      return `\${GetAtt:${obj['Fn::GetAtt'][0]}.${obj['Fn::GetAtt'][1]}}`;
    }
    if (Array.isArray(obj['Fn::Join']) && obj['Fn::Join'].length === 2) {
      const [sep, parts] = obj['Fn::Join'] as [string, unknown[]];
      return parts.map(stringifyResource).join(sep);
    }
  }
  return JSON.stringify(resource);
}

function auditAllIamPolicies(
  json: Record<string, unknown>,
  expected: {
    tableLogicalId: string;
    mediaBucketLogicalId: string;
    frontendBucketLogicalId: string;
    iconfinderSecretRef: string;
  },
): void {
  const resources = getResources(json);
  const iamPolicies = Object.entries(resources).filter(
    ([, res]) => res.Type === 'AWS::IAM::Policy',
  );
  assert.ok(iamPolicies.length >= 1, 'Expected at least one AWS::IAM::Policy');

  const allowedDynamoActions = new Set([
    'dynamodb:GetItem',
    'dynamodb:PutItem',
    'dynamodb:UpdateItem',
    'dynamodb:DeleteItem',
    'dynamodb:Query',
  ]);
  const allowedS3Actions = new Set([
    's3:GetObject',
    's3:PutObject',
    's3:DeleteObject',
    's3:HeadObject',
  ]);
  const allowedSecretsActions = new Set(['secretsmanager:GetSecretValue']);

  const seenDynamo = new Set<string>();
  const seenS3 = new Set<string>();
  const seenSecrets = new Set<string>();

  for (const [policyId, res] of iamPolicies) {
    const doc = res.Properties?.PolicyDocument as
      | { Statement?: Array<Record<string, unknown>> }
      | undefined;
    const statements = toArray(doc?.Statement);
    assert.ok(statements.length > 0, `Policy ${policyId} has no statements`);

    for (const stmt of statements) {
      const actions = toArray(stmt.Action as string | string[]);
      const stmtResources = toArray(stmt.Resource);
      const renderedResources = stmtResources.map(stringifyResource);

      for (const rendered of renderedResources) {
        assert.ok(
          !rendered.includes(expected.frontendBucketLogicalId),
          `IAM policy ${policyId} must never reference FrontendBucket (${rendered})`,
        );
      }

      for (const action of actions) {
        assert.notEqual(
          action,
          'dynamodb:Scan',
          `IAM policy ${policyId} must not grant dynamodb:Scan`,
        );
        assert.notEqual(
          action,
          's3:ListBucket',
          `IAM policy ${policyId} must not grant s3:ListBucket`,
        );
        assert.ok(
          !action.endsWith(':*') && action !== '*',
          `IAM policy ${policyId} must not grant wildcard action "${action}"`,
        );

        if (action.startsWith('dynamodb:')) {
          assert.ok(
            allowedDynamoActions.has(action),
            `Unexpected DynamoDB action "${action}" in ${policyId}`,
          );
          seenDynamo.add(action);
          for (const rendered of renderedResources) {
            assert.notEqual(rendered, '*', `Wildcard resource on ${action}`);
            assert.ok(
              rendered === `\${GetAtt:${expected.tableLogicalId}.Arn}` ||
                rendered ===
                  `\${GetAtt:${expected.tableLogicalId}.Arn}/index/GSI1`,
              `DynamoDB resource "${rendered}" must be table ARN or GSI1 ARN`,
            );
          }
        } else if (action.startsWith('s3:')) {
          assert.ok(
            allowedS3Actions.has(action),
            `Unexpected S3 action "${action}" in ${policyId}`,
          );
          seenS3.add(action);
          for (const rendered of renderedResources) {
            assert.notEqual(rendered, '*', `Wildcard resource on ${action}`);
            assert.equal(
              rendered,
              `\${GetAtt:${expected.mediaBucketLogicalId}.Arn}/media/*`,
              `S3 resource "${rendered}" must be scoped strictly to MediaBucket /media/*`,
            );
          }
        } else if (action.startsWith('secretsmanager:')) {
          assert.ok(
            allowedSecretsActions.has(action),
            `Unexpected Secrets Manager action "${action}" in ${policyId}`,
          );
          seenSecrets.add(action);
          for (const rendered of renderedResources) {
            assert.notEqual(rendered, '*', `Wildcard resource on ${action}`);
            assert.equal(
              rendered,
              expected.iconfinderSecretRef,
              `Secrets Manager resource "${rendered}" must be scoped strictly to IconfinderSecret`,
            );
          }
        } else {
          assert.fail(`Unexpected IAM action "${action}" in ${policyId}`);
        }
      }
    }
  }

  assert.deepEqual(
    seenDynamo,
    allowedDynamoActions,
    'All expected DynamoDB least-privilege actions must be granted',
  );
  assert.deepEqual(
    seenS3,
    allowedS3Actions,
    'All expected S3 Media least-privilege actions must be granted',
  );
  assert.deepEqual(
    seenSecrets,
    allowedSecretsActions,
    'secretsmanager:GetSecretValue must be granted',
  );
}

describe('VideoStorytellerStack security, architecture, and IAM invariants', () => {
  const dev = synthStack({ stage: 'dev' });
  const prod = synthStack({
    stage: 'prod',
    googleOAuthSecretArn: SAMPLE_GOOGLE_SECRET_ARN,
    iconfinderSecretArn: SAMPLE_ICONFINDER_SECRET_ARN,
    customDomainName: 'stories.example.com',
    extraCorsOrigins: ['https://preview.example.com/'],
  });

  it('locks down both S3 buckets with BlockPublicAccess, SSE, BucketOwnerEnforced, and SSL-only policies', () => {
    dev.template.resourceCountIs('AWS::S3::Bucket', 2);

    const resources = getResources(dev.json);
    const frontendId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::S3::Bucket',
      'FrontendBucket',
    );
    const mediaId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::S3::Bucket',
      'MediaBucket',
    );

    for (const bucketId of [frontendId, mediaId]) {
      const props = resources[bucketId].Properties ?? {};
      assert.deepEqual(props.PublicAccessBlockConfiguration, {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
      assert.deepEqual(props.BucketEncryption, {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      });
      assert.deepEqual(props.OwnershipControls, {
        Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }],
      });
    }

    // Both buckets enforce SSL via Deny when aws:SecureTransport == "false"
    for (const bucketId of [frontendId, mediaId]) {
      dev.template.hasResourceProperties('AWS::S3::BucketPolicy', {
        Bucket: { Ref: bucketId },
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: 's3:*',
              Effect: 'Deny',
              Condition: { Bool: { 'aws:SecureTransport': 'false' } },
            }),
          ]),
        },
      });
    }

    // MediaBucket has ZERO Allow statements (no public read, no CloudFront origin)
    const mediaPolicyEntry = Object.values(resources).find(
      (res) =>
        res.Type === 'AWS::S3::BucketPolicy' &&
        (res.Properties?.Bucket as { Ref?: string } | undefined)?.Ref ===
          mediaId,
    );
    assert.ok(mediaPolicyEntry, 'MediaBucketPolicy must exist');
    const mediaStatements = toArray(
      (
        mediaPolicyEntry.Properties?.PolicyDocument as {
          Statement?: Array<Record<string, unknown>>;
        }
      )?.Statement,
    );
    assert.equal(
      mediaStatements.filter((s) => s.Effect === 'Allow').length,
      0,
      'MediaBucket must have zero Allow statements in its bucket policy',
    );
  });

  it('configures MediaBucket CORS, range exposed headers, and 1-day multipart abort lifecycle', () => {
    const devMediaId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::S3::Bucket',
      'MediaBucket',
    );
    const devMediaProps = getResources(dev.json)[devMediaId].Properties ?? {};
    const devCorsRules = (
      devMediaProps.CorsConfiguration as {
        CorsRules: Array<Record<string, unknown>>;
      }
    ).CorsRules;
    assert.equal(devCorsRules.length, 1);
    assert.deepEqual(devCorsRules[0].AllowedMethods, ['PUT', 'GET', 'HEAD']);
    assert.deepEqual(devCorsRules[0].AllowedHeaders, [
      'Content-Type',
      'Content-Length',
      'Range',
    ]);
    assert.deepEqual(devCorsRules[0].ExposedHeaders, [
      'ETag',
      'Accept-Ranges',
      'Content-Range',
      'Content-Length',
    ]);
    assert.equal(devCorsRules[0].MaxAge, 600);
    assert.ok(
      (devCorsRules[0].AllowedOrigins as unknown[]).includes(
        'http://localhost:3000',
      ),
      'dev MediaBucket CORS must allow localhost:3000',
    );

    assert.deepEqual(devMediaProps.LifecycleConfiguration, {
      Rules: [
        {
          Id: 'AbortIncompleteMultipartUploads',
          Status: 'Enabled',
          AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
        },
      ],
    });

    // Prod MediaBucket CORS must NOT include localhost and must include custom domain & extra origins
    const prodMediaId = findLogicalIdByPathPrefix(
      prod.json,
      'AWS::S3::Bucket',
      'MediaBucket',
    );
    const prodOrigins = (
      (
        getResources(prod.json)[prodMediaId].Properties?.CorsConfiguration as {
          CorsRules: Array<{ AllowedOrigins: unknown[] }>;
        }
      ).CorsRules[0].AllowedOrigins
    ).map(stringifyResource);
    assert.ok(
      !prodOrigins.some((o) => o.includes('localhost') || o.includes('127.0.0.1')),
      'prod MediaBucket CORS must not allow localhost origins',
    );
    assert.ok(prodOrigins.includes('https://stories.example.com'));
    assert.ok(prodOrigins.includes('https://preview.example.com'));
  });

  it('configures CloudFront OAC, /api/* CACHING_DISABLED, SPA Function on default only, zero CustomErrorResponses, and security headers', () => {
    dev.template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    dev.template.hasResourceProperties(
      'AWS::CloudFront::OriginAccessControl',
      {
        OriginAccessControlConfig: Match.objectLike({
          OriginAccessControlOriginType: 's3',
          SigningBehavior: 'always',
          SigningProtocol: 'sigv4',
        }),
      },
    );

    const distId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::CloudFront::Distribution',
      'Distribution',
    );
    const mediaId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::S3::Bucket',
      'MediaBucket',
    );
    const distConfig = getResources(dev.json)[distId].Properties
      ?.DistributionConfig as Record<string, unknown>;

    // Critical invariant: no distribution-wide error responses (preserves /api/* 404s)
    assert.equal(
      distConfig.CustomErrorResponses,
      undefined,
      'Distribution must NOT configure CustomErrorResponses',
    );

    // MediaBucket must never be attached as a CloudFront origin
    const originsList = distConfig.Origins as Array<Record<string, unknown>>;
    assert.equal(originsList.length, 2);
    assert.ok(
      !JSON.stringify(originsList).includes(mediaId),
      'MediaBucket must not be a CloudFront origin',
    );

    // Default behavior has viewer-request Function + SecurityHeadersPolicy + redirect-to-https
    const defaultBehavior = distConfig.DefaultCacheBehavior as Record<
      string,
      unknown
    >;
    assert.equal(defaultBehavior.ViewerProtocolPolicy, 'redirect-to-https');
    assert.ok(defaultBehavior.ResponseHeadersPolicyId);
    const defaultFnAssocs = toArray(
      defaultBehavior.FunctionAssociations as Array<Record<string, unknown>>,
    );
    assert.equal(defaultFnAssocs.length, 1);
    assert.equal(defaultFnAssocs[0].EventType, 'viewer-request');

    // /api/* behavior has ALLOW_ALL, CACHING_DISABLED, ALL_VIEWER_EXCEPT_HOST_HEADER, no FunctionAssociations
    const cacheBehaviors = distConfig.CacheBehaviors as Array<
      Record<string, unknown>
    >;
    assert.equal(cacheBehaviors.length, 1);
    const apiBehavior = cacheBehaviors[0];
    assert.equal(apiBehavior.PathPattern, '/api/*');
    assert.deepEqual(apiBehavior.AllowedMethods, [
      'GET',
      'HEAD',
      'OPTIONS',
      'PUT',
      'PATCH',
      'POST',
      'DELETE',
    ]);
    assert.equal(
      apiBehavior.CachePolicyId,
      '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
      'Must use Managed-CachingDisabled policy',
    );
    assert.equal(
      apiBehavior.OriginRequestPolicyId,
      'b689b0a8-53d0-40ab-baf2-68738e2966ac',
      'Must use Managed-AllViewerExceptHostHeader policy',
    );
    assert.equal(apiBehavior.ViewerProtocolPolicy, 'redirect-to-https');
    assert.equal(
      apiBehavior.FunctionAssociations,
      undefined,
      '/api/* must NOT attach the SPA rewrite CloudFront Function',
    );

    // Security response headers policy
    dev.template.hasResourceProperties(
      'AWS::CloudFront::ResponseHeadersPolicy',
      {
        ResponseHeadersPolicyConfig: {
          SecurityHeadersConfig: {
            StrictTransportSecurity: {
              AccessControlMaxAgeSec: 63072000,
              IncludeSubdomains: true,
              Override: true,
            },
            ContentTypeOptions: { Override: true },
            FrameOptions: { FrameOption: 'DENY', Override: true },
            ReferrerPolicy: {
              ReferrerPolicy: 'strict-origin-when-cross-origin',
              Override: true,
            },
          },
        },
      },
    );

    // Verify synthesized SPA rewrite CloudFront Function runtime logic
    const fnId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::CloudFront::Function',
      'SpaRewriteFunction',
    );
    const fnCode = getResources(dev.json)[fnId].Properties
      ?.FunctionCode as string;
    const context = vm.createContext({});
    vm.runInContext(fnCode, context);
    const invoke = (uri: string): string =>
      (
        context.handler({ request: { uri } }) as { uri: string }
      ).uri;

    assert.equal(invoke('/'), '/');
    assert.equal(invoke('/canvas/story-123'), '/index.html');
    assert.equal(invoke('/images'), '/index.html');
    assert.equal(invoke('/auth/callback'), '/index.html');
    assert.equal(invoke('/dashboard/'), '/index.html');
    assert.equal(invoke('/static/js/main.abcdef.js'), '/static/js/main.abcdef.js');
    assert.equal(invoke('/manifest.json'), '/manifest.json');
    assert.equal(invoke('/api/public/stories/abc'), '/api/public/stories/abc');
  });

  it('configures Cognito public PKCE client, Google IdP via Secrets Manager, and stage-aware removal policies', () => {
    dev.template.hasResourceProperties('AWS::Cognito::UserPool', {
      UsernameAttributes: ['email'],
      Schema: Match.arrayWith([
        Match.objectLike({ Name: 'email', Required: true }),
        Match.objectLike({ Name: 'name', Required: false }),
        Match.objectLike({ Name: 'picture', Required: false }),
        Match.objectLike({ Name: 'phone_number', Required: false }),
      ]),
    });

    dev.template.resourceCountIs('AWS::Cognito::UserPoolDomain', 1);

    dev.template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthScopes: ['openid', 'email', 'profile'],
      SupportedIdentityProviders: ['Google'],
      IdTokenValidity: 60,
      AccessTokenValidity: 60,
      RefreshTokenValidity: 43200,
      PreventUserExistenceErrors: 'ENABLED',
    });

    // Google IdP must resolve client_id and client_secret from Secrets Manager, never literals
    for (const variant of [dev, prod]) {
      const idpId = findLogicalIdByPathPrefix(
        variant.json,
        'AWS::Cognito::UserPoolIdentityProvider',
        'GoogleIdentityProvider',
      );
      const idpProps = getResources(variant.json)[idpId].Properties ?? {};
      const providerDetails = idpProps.ProviderDetails as Record<
        string,
        unknown
      >;
      assert.equal(idpProps.ProviderName, 'Google');
      assert.equal(idpProps.ProviderType, 'Google');
      assert.equal(providerDetails.authorize_scopes, 'openid email profile');
      assert.deepEqual(idpProps.AttributeMapping, {
        email: 'email',
        name: 'name',
        picture: 'picture',
      });

      const clientIdRef = stringifyResource(providerDetails.client_id);
      const clientSecretRef = stringifyResource(providerDetails.client_secret);
      assert.match(
        clientIdRef,
        /^\{\{resolve:secretsmanager:.+:SecretString:clientId::\}\}$/,
      );
      assert.match(
        clientSecretRef,
        /^\{\{resolve:secretsmanager:.+:SecretString:clientSecret::\}\}$/,
      );
    }

    // Prod UserPool has RetentionPolicy=Retain and no localhost callback URLs
    const prodPoolId = findLogicalIdByPathPrefix(
      prod.json,
      'AWS::Cognito::UserPool',
      'UserPool',
    );
    assert.equal(getResources(prod.json)[prodPoolId].DeletionPolicy, 'Retain');

    const prodClientId = findLogicalIdByPathPrefix(
      prod.json,
      'AWS::Cognito::UserPoolClient',
      'UserPoolSpaPublicClient',
    );
    const prodCallbacks = (
      getResources(prod.json)[prodClientId].Properties
        ?.CallbackURLs as unknown[]
    ).map(stringifyResource);
    assert.ok(
      !prodCallbacks.some((u) => u.includes('localhost')),
      'prod Cognito callback URLs must not include localhost',
    );
    assert.ok(prodCallbacks.includes('https://stories.example.com/auth/callback'));
  });

  it('configures DynamoDB single table with PK/SK, GSI1, PAY_PER_REQUEST, ttlEpoch, and PITR in prod', () => {
    for (const [variant, expectedPitr, expectedDelete] of [
      [dev, false, 'Delete'],
      [prod, true, 'Retain'],
    ] as const) {
      variant.template.hasResourceProperties('AWS::DynamoDB::Table', {
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'SK', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'GSI1',
            KeySchema: [
              { AttributeName: 'GSI1PK', KeyType: 'HASH' },
              { AttributeName: 'GSI1SK', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
        SSESpecification: { SSEEnabled: true },
        TimeToLiveSpecification: {
          AttributeName: 'ttlEpoch',
          Enabled: true,
        },
        PointInTimeRecoverySpecification: {
          PointInTimeRecoveryEnabled: expectedPitr,
        },
      });

      const tableId = findLogicalIdByPathPrefix(
        variant.json,
        'AWS::DynamoDB::Table',
        'AppTable',
      );
      assert.equal(
        getResources(variant.json)[tableId].DeletionPolicy,
        expectedDelete,
      );
    }
  });

  it('configures Node 24 ARM64 Lambda, HTTP API ANY /api/{proxy+}, and non-secret environment variables', () => {
    dev.template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      MemorySize: 512,
      Timeout: 30,
      Environment: {
        Variables: {
          TABLE_NAME: Match.anyValue(),
          MEDIA_BUCKET_NAME: Match.anyValue(),
          COGNITO_USER_POOL_ID: Match.anyValue(),
          COGNITO_CLIENT_ID: Match.anyValue(),
          ICONFINDER_SECRET_ARN: Match.anyValue(),
          ALLOWED_ORIGINS: Match.anyValue(),
          PUBLIC_API_ORIGIN: Match.anyValue(),
          MEDIA_URL_TTL_SECONDS: '300',
          PUBLIC_MEDIA_REDIRECT_TTL_SECONDS: '60',
        },
      },
    });

    // Ensure no literal secret values leak into Lambda environment variables
    const fnId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::Lambda::Function',
      'ApiFunction',
    );
    const envVars = (
      getResources(dev.json)[fnId].Properties?.Environment as {
        Variables: Record<string, unknown>;
      }
    ).Variables;
    assert.deepEqual(
      Object.keys(envVars).sort(),
      [
        'ALLOWED_ORIGINS',
        'COGNITO_CLIENT_ID',
        'COGNITO_USER_POOL_ID',
        'ICONFINDER_SECRET_ARN',
        'MEDIA_BUCKET_NAME',
        'MEDIA_URL_TTL_SECONDS',
        'PUBLIC_API_ORIGIN',
        'PUBLIC_MEDIA_REDIRECT_TTL_SECONDS',
        'TABLE_NAME',
      ],
    );

    dev.template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      ProtocolType: 'HTTP',
    });
    dev.template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'ANY /api/{proxy+}',
      AuthorizationType: 'NONE',
    });
    dev.template.hasResourceProperties('AWS::ApiGatewayV2::Integration', {
      IntegrationType: 'AWS_PROXY',
      PayloadFormatVersion: '2.0',
    });

    // Prod imports both secrets instead of creating placeholder Secrets Manager resources
    prod.template.resourceCountIs('AWS::SecretsManager::Secret', 0);
    prod.template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          ICONFINDER_SECRET_ARN: SAMPLE_ICONFINDER_SECRET_ARN,
          PUBLIC_API_ORIGIN: 'https://stories.example.com',
        }),
      },
    });
  });

  it('passes full least-privilege IAM policy audit across every AWS::IAM::Policy in dev and prod', () => {
    const devTableId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::DynamoDB::Table',
      'AppTable',
    );
    const devMediaId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::S3::Bucket',
      'MediaBucket',
    );
    const devFrontendId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::S3::Bucket',
      'FrontendBucket',
    );
    const devSecretId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::SecretsManager::Secret',
      'IconfinderSecret',
    );

    auditAllIamPolicies(dev.json, {
      tableLogicalId: devTableId,
      mediaBucketLogicalId: devMediaId,
      frontendBucketLogicalId: devFrontendId,
      iconfinderSecretRef: `\${Ref:${devSecretId}}`,
    });

    const prodTableId = findLogicalIdByPathPrefix(
      prod.json,
      'AWS::DynamoDB::Table',
      'AppTable',
    );
    const prodMediaId = findLogicalIdByPathPrefix(
      prod.json,
      'AWS::S3::Bucket',
      'MediaBucket',
    );
    const prodFrontendId = findLogicalIdByPathPrefix(
      prod.json,
      'AWS::S3::Bucket',
      'FrontendBucket',
    );

    auditAllIamPolicies(prod.json, {
      tableLogicalId: prodTableId,
      mediaBucketLogicalId: prodMediaId,
      frontendBucketLogicalId: prodFrontendId,
      iconfinderSecretRef: SAMPLE_ICONFINDER_SECRET_ARN,
    });
  });

  it('exports all 10 required CfnOutputs', () => {
    const expectedOutputs = [
      'DistributionUrl',
      'DistributionId',
      'FrontendBucketName',
      'MediaBucketName',
      'ApiEndpoint',
      'TableName',
      'CognitoUserPoolId',
      'CognitoClientId',
      'CognitoDomainUrl',
      'IconfinderSecretArn',
    ];

    for (const variant of [dev, prod]) {
      for (const outputKey of expectedOutputs) {
        variant.template.hasOutput(outputKey, {
          Value: Match.anyValue(),
        });
      }
    }
  });

  it('bundles a TypeScript Lambda entry offline via local esbuild when apiEntry is provided', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cdk-esbuild-'));
    const srcDir = path.join(tmpDir, 'src');
    const entryFile = path.join(srcDir, 'lambda.ts');
    try {
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'package-lock.json'),
        JSON.stringify({ name: 'test-backend', lockfileVersion: 3, packages: {} }),
        'utf8',
      );
      fs.writeFileSync(
        entryFile,
        'export const handler = async (): Promise<{ statusCode: number }> => ({ statusCode: 200 });\n',
        'utf8',
      );
      const app = new cdk.App();
      const stack = new VideoStorytellerStack(app, 'VideoStorytellerEsbuildTest', {
        stage: 'dev',
        apiEntry: entryFile,
      });
      const template = Template.fromStack(stack);
      template.hasResourceProperties('AWS::Lambda::Function', {
        Runtime: 'nodejs24.x',
        Architectures: ['arm64'],
        Handler: 'index.handler',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
