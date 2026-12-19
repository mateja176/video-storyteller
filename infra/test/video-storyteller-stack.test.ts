import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as nodeModule from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as vm from 'node:vm';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as esbuild from 'esbuild';
import {
  validateCognitoDomainPrefix,
  VideoStorytellerStack,
  VideoStorytellerStackProps,
} from '../lib/video-storyteller-stack';

const TEST_STUB_CODE = lambda.Code.fromInline(
  'exports.handler = async () => ({ statusCode: 200, body: "ok" });',
);

const SAMPLE_GOOGLE_SECRET_ARN =
  'arn:aws:secretsmanager:us-east-1:111122223333:secret:video-storyteller/prod/google-oauth-AbCdEf';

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
  ]);

  const seenDynamo = new Set<string>();
  const seenS3 = new Set<string>();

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
        assert.notEqual(
          action,
          's3:HeadObject',
          `IAM policy ${policyId} must not grant invalid action s3:HeadObject`,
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

}

describe('VideoStorytellerStack security, architecture, and IAM invariants', () => {
  const dev = synthStack({ stage: 'dev' });
  const prod = synthStack({
    stage: 'prod',
    googleOAuthSecretArn: SAMPLE_GOOGLE_SECRET_ARN,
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

    // Prod imports the Google secret instead of creating placeholder Secrets Manager resources
    prod.template.resourceCountIs('AWS::SecretsManager::Secret', 0);
    prod.template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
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


    auditAllIamPolicies(dev.json, {
      tableLogicalId: devTableId,
      mediaBucketLogicalId: devMediaId,
      frontendBucketLogicalId: devFrontendId,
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
    });
  });

  it('exports all 9 required CfnOutputs', () => {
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

  it('scopes default Cognito domain prefix to account for both unresolved and resolved accounts, and supports validated overrides', () => {
    const devDomainId = findLogicalIdByPathPrefix(
      dev.json,
      'AWS::Cognito::UserPoolDomain',
      'UserPoolHostedUiDomain',
    );
    const devDomain = getResources(dev.json)[devDomainId].Properties?.Domain as {
      'Fn::Join'?: [string, unknown[]];
    };
    assert.ok(
      Array.isArray(devDomain?.['Fn::Join']),
      'Offline synth with unresolved account must use Fn::Join with AWS::AccountId',
    );
    assert.equal(devDomain['Fn::Join'][0], '');
    const devParts = devDomain['Fn::Join'][1];
    assert.equal(devParts.length, 3);
    assert.equal(devParts[0], 'video-storyteller-dev-');
    assert.deepEqual(devParts[1], { Ref: 'AWS::AccountId' });
    assert.match(String(devParts[2]), /^-[0-9a-f]{8}$/);
    const renderedUnresolvedDev = `${devParts[0]}123456789012${devParts[2]}`;
    assert.equal(
      validateCognitoDomainPrefix(renderedUnresolvedDev),
      renderedUnresolvedDev,
    );

    const prodDomainId = findLogicalIdByPathPrefix(
      prod.json,
      'AWS::Cognito::UserPoolDomain',
      'UserPoolHostedUiDomain',
    );
    const prodDomain = getResources(prod.json)[prodDomainId].Properties
      ?.Domain as {
      'Fn::Join'?: [string, unknown[]];
    };
    assert.ok(Array.isArray(prodDomain?.['Fn::Join']));
    assert.equal(prodDomain['Fn::Join'][1][0], 'video-storyteller-prod-');
    assert.deepEqual(prodDomain['Fn::Join'][1][1], { Ref: 'AWS::AccountId' });
    assert.match(String(prodDomain['Fn::Join'][1][2]), /^-[0-9a-f]{8}$/);

    // Resolved accounts produce concrete valid prefixes that differ across accounts and stages
    const resolvedAcctA = synthStack({
      stage: 'prod',
      env: { account: '111122223333', region: 'us-east-1' },
    });
    const resolvedAcctB = synthStack({
      stage: 'prod',
      env: { account: '444455556666', region: 'us-east-1' },
    });
    const resolvedDevA = synthStack({
      stage: 'dev',
      env: { account: '111122223333', region: 'us-east-1' },
    });

    const getDomainProp = (json: Record<string, unknown>): unknown => {
      const id = findLogicalIdByPathPrefix(
        json,
        'AWS::Cognito::UserPoolDomain',
        'UserPoolHostedUiDomain',
      );
      return getResources(json)[id].Properties?.Domain;
    };

    const domainA = getDomainProp(resolvedAcctA.json);
    const domainB = getDomainProp(resolvedAcctB.json);
    const domainDevA = getDomainProp(resolvedDevA.json);
    assert.equal(typeof domainA, 'string');
    assert.equal(typeof domainB, 'string');
    assert.equal(typeof domainDevA, 'string');
    assert.match(
      domainA as string,
      /^video-storyteller-prod-111122223333-[0-9a-f]{8}$/,
    );
    assert.match(
      domainB as string,
      /^video-storyteller-prod-444455556666-[0-9a-f]{8}$/,
    );
    assert.match(
      domainDevA as string,
      /^video-storyteller-dev-111122223333-[0-9a-f]{8}$/,
    );
    assert.notEqual(domainA, domainB);
    assert.notEqual(domainA, domainDevA);
    assert.equal(validateCognitoDomainPrefix(domainA as string), domainA);

    // Explicit override replaces the default prefix and works at boundary lengths (1 and 63)
    const customOverride = synthStack({
      stage: 'prod',
      cognitoDomainPrefix: 'custom-storyteller-2026',
    });
    assert.equal(
      getDomainProp(customOverride.json),
      'custom-storyteller-2026',
    );
    customOverride.template.hasOutput('CognitoDomainUrl', {
      Value: Match.anyValue(),
    });
    assert.equal(validateCognitoDomainPrefix('a'), 'a');
    const maxLenPrefix = `a${'b'.repeat(61)}c`;
    assert.equal(validateCognitoDomainPrefix(maxLenPrefix), maxLenPrefix);

    // Invalid overrides fail at synth time
    const invalidPrefixes = [
      '',
      '   ',
      'UpperCase',
      '-leading-hyphen',
      'trailing-hyphen-',
      'has_underscore',
      'has.dot',
      'has space',
      'a'.repeat(64),
      'my-aws-storyteller',
      'my-amazon-storyteller',
      'my-cognito-storyteller',
    ];
    for (const invalid of invalidPrefixes) {
      assert.throws(
        () =>
          synthStack({
            stage: 'prod',
            cognitoDomainPrefix: invalid,
          }),
        /cognitoDomainPrefix/i,
        `Expected invalid cognitoDomainPrefix "${invalid}" to throw`,
      );
    }
  });

  it('bundles locked AWS SDK clients and presigner into the real backend Lambda asset and loads with no runtime AWS SDK', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const backendLock = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'backend', 'package-lock.json'), 'utf8'),
    ) as { packages: Record<string, { version?: string }> };
    const lockedS3Version =
      backendLock.packages['node_modules/@aws-sdk/client-s3']?.version;
    assert.ok(lockedS3Version, 'backend/package-lock.json must lock @aws-sdk/client-s3');

    const synthOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cdk-real-bundle-'));
    const isolatedRunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cdk-isolated-run-'));
    try {
      const app = new cdk.App({ outdir: synthOutDir });
      new VideoStorytellerStack(app, 'VideoStorytellerRealBundleTest', {
        stage: 'prod',
        env: { account: '111122223333', region: 'us-east-1' },
      });
      app.synth();

      const assetBundlePath = findSynthesizedLambdaBundle(synthOutDir);
      const bundleCode = fs.readFileSync(assetBundlePath, 'utf8');
      assertZeroExternalNonBuiltinImports(
        assetBundlePath,
        bundleCode,
        'default in-process esbuild bundle',
      );
      assert.ok(
        bundleCode.includes(lockedS3Version),
        `Bundled index.mjs should embed locked AWS SDK version ${lockedS3Version}`,
      );

      // Copy ONLY index.mjs to an isolated directory with zero node_modules and execute in fresh Node
      const isolatedBundlePath = path.join(isolatedRunDir, 'index.mjs');
      fs.copyFileSync(assetBundlePath, isolatedBundlePath);

      const probeScript = [
        `const mod = await import(${JSON.stringify(pathToFileURL(isolatedBundlePath).href)});`,
        'if (typeof mod.handler !== "function" || typeof mod.createLambdaApp !== "function" || typeof mod.createLambdaHandler !== "function") {',
        '  throw new Error("Missing expected Lambda exports");',
        '}',
        'const env = {',
        '  TABLE_NAME: "test-table",',
        '  MEDIA_BUCKET_NAME: "test-media-bucket",',
        '  COGNITO_USER_POOL_ID: "us-east-1_TestPool",',
        '  COGNITO_CLIENT_ID: "test-client-id",',
        '  ALLOWED_ORIGINS: "https://d111111abcdef8.cloudfront.net",',
        '  PUBLIC_API_ORIGIN: "https://d111111abcdef8.cloudfront.net",',
        '  AWS_REGION: "us-east-1",',
        '  AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",',
        '  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",',
        '};',
        'const handler = mod.createLambdaHandler(env);',
        'const unauthRes = await handler({',
        '  version: "2.0",',
        '  routeKey: "GET /api/me",',
        '  rawPath: "/api/me",',
        '  rawQueryString: "",',
        '  headers: { host: "d111111abcdef8.cloudfront.net" },',
        '  requestContext: {',
        '    accountId: "111122223333",',
        '    apiId: "api",',
        '    domainName: "d111111abcdef8.cloudfront.net",',
        '    domainPrefix: "d111111abcdef8",',
        '    http: { method: "GET", path: "/api/me", protocol: "HTTP/1.1", sourceIp: "127.0.0.1", userAgent: "probe" },',
        '    requestId: "req-1",',
        '    routeKey: "GET /api/me",',
        '    stage: "$default",',
        '    time: "01/Jan/2026:00:00:00 +0000",',
        '    timeEpoch: 1767225600000,',
        '  },',
        '  isBase64Encoded: false,',
        '}, {});',
        'if (unauthRes.statusCode !== 401) {',
        '  throw new Error(`Expected 401 for unauth /api/me, got ${unauthRes.statusCode}`);',
        '}',
        'const app = mod.createLambdaApp(env, {',
        '  authVerifier: { verifyIdToken: async () => ({ uid: "user-1", email: "u@example.com", displayName: "U", phoneNumber: "", photoURL: "" }) },',
        '  dynamoDocClient: { send: async () => ({}) },',
        '});',
        'const uploadRes = await app.request("https://d111111abcdef8.cloudfront.net/api/media/upload-url", {',
        '  method: "POST",',
        '  headers: { authorization: "Bearer dummy", "content-type": "application/json" },',
        '  body: JSON.stringify({ kind: "image", filename: "probe.png", contentType: "image/png", size: 1234, width: 100, height: 100 }),',
        '});',
        'if (uploadRes.status !== 200) {',
        '  throw new Error(`Expected 200 from upload-url, got ${uploadRes.status}: ${await uploadRes.text()}`);',
        '}',
        'const payload = await uploadRes.json();',
        'if (typeof payload.uploadUrl !== "string" || !payload.uploadUrl.includes("X-Amz-Signature=")) {',
        '  throw new Error(`Expected SigV4 presigned URL, got ${JSON.stringify(payload)}`);',
        '}',
        'console.log(JSON.stringify({ unauthStatus: unauthRes.statusCode, presignedHost: new URL(payload.uploadUrl).host }));',
      ].join('\n');

      const stdout = execFileSync(
        process.execPath,
        ['--input-type=module', '-e', probeScript],
        {
          cwd: isolatedRunDir,
          env: {
            PATH: process.env.PATH ?? '',
            NODE_PATH: '',
            AWS_REGION: 'us-east-1',
            AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
            AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
          },
          encoding: 'utf8',
        },
      );
      const parsed = JSON.parse(stdout.trim()) as {
        unauthStatus: number;
        presignedHost: string;
      };
      assert.equal(parsed.unauthStatus, 401);
      assert.equal(parsed.presignedHost, 'test-media-bucket.s3.us-east-1.amazonaws.com');
    } finally {
      fs.rmSync(synthOutDir, { recursive: true, force: true });
      fs.rmSync(isolatedRunDir, { recursive: true, force: true });
    }
  });

  it('bundles AWS SDK clients and presigner in the local-esbuild NodejsFunction build path too', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const infraEsbuildBin = path.join(repoRoot, 'infra', 'node_modules', '.bin', 'esbuild');
    const backendNodeModules = path.join(repoRoot, 'backend', 'node_modules');
    assert.ok(fs.existsSync(infraEsbuildBin), 'infra esbuild binary must exist');
    assert.ok(fs.existsSync(backendNodeModules), 'backend node_modules must exist');

    const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cdk-nodejsfn-path-'));
    const synthOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cdk-nodejsfn-out-'));
    const isolatedRunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cdk-nodejsfn-run-'));
    try {
      fs.mkdirSync(path.join(tmpProject, 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmpProject, 'node_modules', '.bin'), { recursive: true });
      fs.symlinkSync(
        infraEsbuildBin,
        path.join(tmpProject, 'node_modules', '.bin', 'esbuild'),
      );
      for (const entry of fs.readdirSync(backendNodeModules)) {
        if (entry === '.bin') {
          continue;
        }
        fs.symlinkSync(
          path.join(backendNodeModules, entry),
          path.join(tmpProject, 'node_modules', entry),
        );
      }
      fs.writeFileSync(
        path.join(tmpProject, 'package.json'),
        JSON.stringify({ name: 'test-nodejsfn-backend', type: 'module' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpProject, 'package-lock.json'),
        JSON.stringify({ name: 'test-nodejsfn-backend', lockfileVersion: 3, packages: {} }),
        'utf8',
      );
      const entryFile = path.join(tmpProject, 'src', 'lambda.ts');
      fs.writeFileSync(
        entryFile,
        [
          "import { DynamoDBClient } from '@aws-sdk/client-dynamodb';",
          "import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';",
          "import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';",
          "import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';",
          "import { getSignedUrl } from '@aws-sdk/s3-request-presigner';",
          '',
          'export const handler = async () => {',
          '  const creds = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };',
          '  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1", credentials: creds }));',
          '  const sm = new SecretsManagerClient({ region: "us-east-1", credentials: creds });',
          '  const s3 = new S3Client({ region: "us-east-1", credentials: creds });',
          '  const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: "b", Key: "media/u/image/a" }), { expiresIn: 60 });',
          '  return { statusCode: 200, hasClients: Boolean(ddb && sm), url };',
          '};',
        ].join('\n'),
        'utf8',
      );

      const app = new cdk.App({ outdir: synthOutDir });
      new VideoStorytellerStack(app, 'VideoStorytellerNodejsFnPathTest', {
        stage: 'dev',
        apiEntry: entryFile,
      });
      app.synth();

      const assetBundlePath = findSynthesizedLambdaBundle(synthOutDir);
      const bundleCode = fs.readFileSync(assetBundlePath, 'utf8');
      assertZeroExternalNonBuiltinImports(
        assetBundlePath,
        bundleCode,
        'NodejsFunction local-esbuild bundle',
      );

      const isolatedBundlePath = path.join(isolatedRunDir, 'index.mjs');
      fs.copyFileSync(assetBundlePath, isolatedBundlePath);
      const stdout = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const mod = await import(${JSON.stringify(pathToFileURL(isolatedBundlePath).href)}); const out = await mod.handler(); console.log(JSON.stringify(out));`,
        ],
        {
          cwd: isolatedRunDir,
          env: { PATH: process.env.PATH ?? '', NODE_PATH: '' },
          encoding: 'utf8',
        },
      );
      const parsed = JSON.parse(stdout.trim()) as {
        statusCode: number;
        hasClients: boolean;
        url: string;
      };
      assert.equal(parsed.statusCode, 200);
      assert.equal(parsed.hasClients, true);
      assert.ok(parsed.url.includes('X-Amz-Signature='));
    } finally {
      fs.rmSync(tmpProject, { recursive: true, force: true });
      fs.rmSync(synthOutDir, { recursive: true, force: true });
      fs.rmSync(isolatedRunDir, { recursive: true, force: true });
    }
  });
});

function findSynthesizedLambdaBundle(synthOutDir: string): string {
  const candidates = fs
    .readdirSync(synthOutDir)
    .filter((name) => name.startsWith('asset.'))
    .map((name) => path.join(synthOutDir, name, 'index.mjs'))
    .filter((filePath) => fs.existsSync(filePath));
  assert.equal(
    candidates.length,
    1,
    `Expected exactly 1 synthesized Lambda index.mjs in ${synthOutDir}, found ${candidates.length}`,
  );
  return candidates[0];
}

function assertZeroExternalNonBuiltinImports(
  bundlePath: string,
  code: string,
  label: string,
): void {
  assert.ok(
    !code.includes('Dynamic require of'),
    `${label} must not contain esbuild ESM dynamic require error shims`,
  );

  const parsed = esbuild.buildSync({
    entryPoints: [bundlePath],
    bundle: false,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'node',
  });
  const inputs = Object.values(parsed.metafile.inputs);
  assert.equal(inputs.length, 1, `${label} should parse as a single ESM module`);

  const requireCalls: string[] = [];
  const nonBuiltins: string[] = [];
  for (const imp of inputs[0].imports) {
    if (imp.kind === 'require-call') {
      requireCalls.push(imp.path);
    }
    if (!nodeModule.isBuiltin(imp.path)) {
      nonBuiltins.push(`${imp.kind}:${imp.path}`);
    }
  }

  assert.deepEqual(
    requireCalls,
    [],
    `${label} must not contain CommonJS require() calls, found: ${requireCalls.join(', ')}`,
  );
  assert.deepEqual(
    nonBuiltins,
    [],
    `${label} must only import Node.js built-in modules, found: ${nonBuiltins.join(', ')}`,
  );
}

it('isolates optional image generation and rejects incomplete budgets or mismatched secrets', () => {
  const stage = 'dev' as const;
  const config = {
    stage,
    env: { region: 'eu-central-1', account: '111122223333' },
    openAiSecretArn:
      'arn:aws:secretsmanager:eu-central-1:111122223333:secret:video-storyteller/dev/openai-ABC123',
    dailyBudgetCents: 100,
    dailyUserLimit: 2,
    maxCostCents: 50,
  };
  const off = synthStack({ stage });
  off.template.resourceCountIs('AWS::SQS::Queue', 0);
  assert.doesNotMatch(JSON.stringify(off.json), /OPENAI_SECRET_ARN|ICONFINDER/i);
  assert.throws(
    () => synthStack({ ...config, dailyBudgetCents: 0 }),
    /positive generation limits/,
  );
  assert.throws(() => synthStack({ ...config, stage: 'prod' }), /Invalid OpenAI/);
  const { template } = synthStack(config);
  template.resourceCountIs('AWS::SQS::Queue', 1);
  template.hasResourceProperties('AWS::Lambda::EventSourceMapping', { BatchSize: 1 });
  const functions = Object.values(template.findResources('AWS::Lambda::Function'));
  const api = functions.find((f) => f.Properties.Environment?.Variables.COGNITO_CLIENT_ID)!;
  const worker = functions.find((f) => f.Properties.Environment?.Variables.OPENAI_SECRET_ARN)!;
  assert.equal(api.Properties.Environment.Variables.OPENAI_SECRET_ARN, undefined);
  assert.ok(api.Properties.Environment.Variables.IMAGE_GENERATION_QUEUE_URL);
  assert.equal(
    worker.Properties.Environment.Variables.OPENAI_SECRET_ARN,
    config.openAiSecretArn,
  );
  const policies = Object.values(template.findResources('AWS::IAM::Policy'));
  const readers = policies.filter((p) =>
    JSON.stringify(p).includes('secretsmanager:GetSecretValue'),
  );
  assert.equal(readers.length, 1);
  assert.match(JSON.stringify(readers[0].Properties.Roles), /ImageWorker/);
  assert.ok(JSON.stringify(readers[0]).includes(config.openAiSecretArn));
});
