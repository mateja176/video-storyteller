import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import * as esbuild from 'esbuild';

export type DeployStage = 'dev' | 'prod';

export interface VideoStorytellerStackProps extends cdk.StackProps {
  readonly stage: DeployStage;
  readonly googleOAuthSecretArn?: string;
  readonly openAiSecretArn?: string;
  readonly dailyUserLimit?: number;
  readonly dailyBudgetCents?: number;
  readonly maxCostCents?: number;
  readonly customDomainName?: string;
  readonly cognitoDomainPrefix?: string;
  readonly apiCode?: lambda.Code;
  readonly apiEntry?: string;
  readonly extraCorsOrigins?: readonly string[];
}

const DEV_LOCAL_CORS_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3211',
] as const;

const DEV_LOCAL_COGNITO_ORIGINS = ['http://localhost:3000'] as const;

const STUB_LAMBDA_INLINE_CODE = [
  'exports.handler = async () => ({',
  '  statusCode: 503,',
  '  headers: {',
  '    "content-type": "application/json",',
  '    "cache-control": "no-store",',
  '    "x-content-type-options": "nosniff",',
  '  },',
  '  body: JSON.stringify({',
  '    error: "service_unavailable",',
  '    message: "Backend Lambda bundle has not been built for this synth stub.",',
  '  }),',
  '});',
].join('\n');

const SPA_REWRITE_FUNCTION_CODE = [
  'function handler(event) {',
  '  var request = event.request;',
  '  var uri = request.uri || "/";',
  '  if (uri === "/" || uri.startsWith("/api/")) {',
  '    return request;',
  '  }',
  '  var lastSegment = uri.slice(uri.lastIndexOf("/") + 1);',
  '  if (!lastSegment || lastSegment.indexOf(".") === -1) {',
  '    request.uri = "/index.html";',
  '  }',
  '  return request;',
  '}',
].join('\n');

const COGNITO_DOMAIN_PREFIX_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const COGNITO_RESERVED_WORDS_REGEX = /aws|amazon|cognito/i;

export function validateCognitoDomainPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('cognitoDomainPrefix must not be empty when provided.');
  }
  if (trimmed.length > 63 || !COGNITO_DOMAIN_PREFIX_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid cognitoDomainPrefix "${trimmed}". Must be 1-63 characters using only lowercase letters, numbers, and hyphens, and must start and end with a letter or number.`,
    );
  }
  if (COGNITO_RESERVED_WORDS_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid cognitoDomainPrefix "${trimmed}". Must not contain reserved words "aws", "amazon", or "cognito".`,
    );
  }
  return trimmed;
}

function resolveDefaultCognitoDomainPrefix(
  stage: DeployStage,
  account: string,
  domainHash: string,
): string {
  const prefix = `video-storyteller-${stage}-${account}-${domainHash}`;
  if (!cdk.Token.isUnresolved(account)) {
    return validateCognitoDomainPrefix(prefix);
  }
  return prefix;
}

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function normalizeDomainToOrigin(domain: string): string {
  const cleaned = domain
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!cleaned) {
    throw new Error('customDomainName must not be empty when provided.');
  }
  return `https://${cleaned}`;
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function isCognitoCallbackOrigin(origin: string): boolean {
  return (
    origin.startsWith('https://') ||
    /^http:\/\/localhost(?::\d+)?$/i.test(origin)
  );
}

function resolveDefaultApiEntry(): string {
  const infraDir =
    path.basename(path.dirname(__dirname)) === 'dist'
      ? path.resolve(__dirname, '..', '..')
      : path.resolve(__dirname, '..');
  return path.resolve(infraDir, '..', 'backend', 'src', 'lambda.ts');
}

function findNearestLockFile(entryPath: string): string | undefined {
  let current = path.dirname(path.resolve(entryPath));
  for (;;) {
    const candidate = path.join(current, 'package-lock.json');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function hasLocalEsbuildBin(startDir: string): boolean {
  let current = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(current, 'node_modules', '.bin', 'esbuild');
    if (fs.existsSync(candidate)) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

export class VideoStorytellerStack extends cdk.Stack {
  public readonly frontendBucket: s3.Bucket;
  public readonly mediaBucket: s3.Bucket;
  public readonly httpApi: apigwv2.HttpApi;
  public readonly distribution: cloudfront.Distribution;
  public readonly table: dynamodb.Table;
  public readonly userPool: cognito.UserPool;
  public readonly userPoolDomain: cognito.UserPoolDomain;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly apiFunction: lambda.Function;

  constructor(scope: Construct, id: string, props: VideoStorytellerStackProps) {
    super(scope, id, props);

    const isProd = props.stage === 'prod';
    const removalPolicy = isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

    this.frontendBucket = new s3.Bucket(this, 'FrontendBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
    });

    // Created before CloudFront so Distribution can reference HttpApi ID without cycling
    // through ApiFunction -> MediaBucket -> Distribution.
    this.httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: `video-storyteller-api-${props.stage}`,
      createDefaultStage: true,
    });

    const spaRewriteFunction = new cloudfront.Function(this, 'SpaRewriteFunction', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: `Rewrite extensionless SPA paths to /index.html (${props.stage})`,
      code: cloudfront.FunctionCode.fromInline(SPA_REWRITE_FUNCTION_CODE),
    });

    const securityHeadersPolicy = new cloudfront.ResponseHeadersPolicy(
      this,
      'SecurityHeadersPolicy',
      {
        comment: `Security response headers for video-storyteller (${props.stage})`,
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: cdk.Duration.seconds(63072000),
            includeSubdomains: true,
            override: true,
          },
          contentTypeOptions: {
            override: true,
          },
          frameOptions: {
            frameOption: cloudfront.HeadersFrameOption.DENY,
            override: true,
          },
          referrerPolicy: {
            referrerPolicy:
              cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
            override: true,
          },
        },
      },
    );

    const apiOriginDomain = `${this.httpApi.apiId}.execute-api.${this.region}.amazonaws.com`;

    // Intentionally omit distribution-wide errorResponses so /api/* 404 responses are never
    // rewritten to 200 /index.html.
    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `video-storyteller (${props.stage})`,
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.frontendBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: securityHeadersPolicy,
        functionAssociations: [
          {
            function: spaRewriteFunction,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      additionalBehaviors: {
        '/api/*': {
          origin: new origins.HttpOrigin(apiOriginDomain, {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
          }),
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy:
            cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        },
      },
    });

    const distributionOrigin = `https://${this.distribution.distributionDomainName}`;
    const customOrigin = props.customDomainName
      ? normalizeDomainToOrigin(props.customDomainName)
      : undefined;
    const extraOrigins = (props.extraCorsOrigins ?? [])
      .map(normalizeOrigin)
      .filter((origin) => origin.length > 0);

    const allowedOrigins = dedupeStrings([
      distributionOrigin,
      ...(customOrigin ? [customOrigin] : []),
      ...(isProd ? [] : DEV_LOCAL_CORS_ORIGINS),
      ...extraOrigins,
    ]);

    const cognitoOrigins = dedupeStrings([
      distributionOrigin,
      ...(customOrigin ? [customOrigin] : []),
      ...(isProd ? [] : DEV_LOCAL_COGNITO_ORIGINS),
      ...extraOrigins.filter(isCognitoCallbackOrigin),
    ]);

    this.mediaBucket = new s3.Bucket(this, 'MediaBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
      cors: [
        {
          allowedOrigins,
          allowedMethods: [
            s3.HttpMethods.PUT,
            s3.HttpMethods.GET,
            s3.HttpMethods.HEAD,
          ],
          allowedHeaders: ['Content-Type', 'Content-Length', 'Range'],
          exposedHeaders: [
            'ETag',
            'Accept-Ranges',
            'Content-Range',
            'Content-Length',
          ],
          maxAge: 600,
        },
      ],
      lifecycleRules: [
        {
          id: 'AbortIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
    });

    this.table = new dynamodb.Table(this, 'AppTable', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'ttlEpoch',
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: isProd,
      },
      removalPolicy,
    });

    this.table.addGlobalSecondaryIndex({
      indexName: 'GSI1',
      partitionKey: { name: 'GSI1PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'GSI1SK', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    const googleOAuthSecret: secretsmanager.ISecret = props.googleOAuthSecretArn
      ? secretsmanager.Secret.fromSecretCompleteArn(
          this,
          'GoogleOAuthSecret',
          props.googleOAuthSecretArn,
        )
      : new secretsmanager.Secret(this, 'GoogleOAuthSecret', {
          description: `Google OAuth client credentials for video-storyteller (${props.stage}). Store JSON keys clientId and clientSecret.`,
          generateSecretString: {
            secretStringTemplate: JSON.stringify({
              clientId: 'PLACEHOLDER_GOOGLE_CLIENT_ID',
            }),
            generateStringKey: 'clientSecret',
          },
          removalPolicy,
        });

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      signInAliases: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
        fullname: { required: false, mutable: true },
        profilePicture: { required: false, mutable: true },
        phoneNumber: { required: false, mutable: true },
      },
      removalPolicy,
    });

    const domainHash = crypto
      .createHash('sha256')
      .update(cdk.Names.uniqueId(this))
      .digest('hex')
      .slice(0, 8);

    const domainPrefix =
      props.cognitoDomainPrefix !== undefined
        ? validateCognitoDomainPrefix(props.cognitoDomainPrefix)
        : resolveDefaultCognitoDomainPrefix(props.stage, this.account, domainHash);

    this.userPoolDomain = this.userPool.addDomain('HostedUiDomain', {
      cognitoDomain: {
        domainPrefix,
      },
    });

    const googleProvider = new cognito.UserPoolIdentityProviderGoogle(
      this,
      'GoogleIdentityProvider',
      {
        userPool: this.userPool,
        clientId: cdk.SecretValue.secretsManager(googleOAuthSecret.secretArn, {
          jsonField: 'clientId',
        }).unsafeUnwrap(),
        clientSecretValue: cdk.SecretValue.secretsManager(
          googleOAuthSecret.secretArn,
          {
            jsonField: 'clientSecret',
          },
        ),
        scopes: ['openid', 'email', 'profile'],
        attributeMapping: {
          email: cognito.ProviderAttribute.GOOGLE_EMAIL,
          fullname: cognito.ProviderAttribute.GOOGLE_NAME,
          profilePicture: cognito.ProviderAttribute.GOOGLE_PICTURE,
        },
      },
    );

    this.userPoolClient = this.userPool.addClient('SpaPublicClient', {
      generateSecret: false,
      supportedIdentityProviders: [
        cognito.UserPoolClientIdentityProvider.GOOGLE,
      ],
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
        },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
        ],
        callbackUrls: cognitoOrigins.map((origin) => `${origin}/auth/callback`),
        logoutUrls: cognitoOrigins.map((origin) => `${origin}/`),
      },
      idTokenValidity: cdk.Duration.hours(1),
      accessTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(30),
      preventUserExistenceErrors: true,
    });
    this.userPoolClient.node.addDependency(googleProvider);

    const apiLogGroup = new logs.LogGroup(this, 'ApiFunctionLogGroup', {
      retention: isProd
        ? logs.RetentionDays.ONE_MONTH
        : logs.RetentionDays.ONE_WEEK,
      removalPolicy,
    });

    const apiEnvironment: Record<string, string> = {
      TABLE_NAME: this.table.tableName,
      MEDIA_BUCKET_NAME: this.mediaBucket.bucketName,
      COGNITO_USER_POOL_ID: this.userPool.userPoolId,
      COGNITO_CLIENT_ID: this.userPoolClient.userPoolClientId,
      ALLOWED_ORIGINS: allowedOrigins.join(','),
      PUBLIC_API_ORIGIN: customOrigin ?? distributionOrigin,
      MEDIA_URL_TTL_SECONDS: '300',
      PUBLIC_MEDIA_REDIRECT_TTL_SECONDS: '60',
    };

    const sharedLambdaProps = {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      logGroup: apiLogGroup,
      environment: apiEnvironment,
    };

    if (props.apiCode) {
      this.apiFunction = new lambda.Function(this, 'ApiFunction', {
        ...sharedLambdaProps,
        code: props.apiCode,
        handler: 'index.handler',
      });
    } else if (process.env.CDK_SYNTH_STUB_LAMBDA === '1') {
      this.apiFunction = new lambda.Function(this, 'ApiFunction', {
        ...sharedLambdaProps,
        code: lambda.Code.fromInline(STUB_LAMBDA_INLINE_CODE),
        handler: 'index.handler',
      });
    } else {
      const entryPath = path.resolve(props.apiEntry ?? resolveDefaultApiEntry());
      if (!fs.existsSync(entryPath)) {
        throw new Error(
          `Cannot find Lambda entry file at ${entryPath}. Build backend/ first or set CDK_SYNTH_STUB_LAMBDA=1 for offline stub synthesis.`,
        );
      }
      const depsLockFilePath = findNearestLockFile(entryPath);
      const projectRoot = depsLockFilePath
        ? path.dirname(depsLockFilePath)
        : path.dirname(entryPath);

      if (depsLockFilePath && hasLocalEsbuildBin(projectRoot)) {
        this.apiFunction = new lambdaNodejs.NodejsFunction(this, 'ApiFunction', {
          ...sharedLambdaProps,
          entry: entryPath,
          projectRoot,
          depsLockFilePath,
          handler: 'handler',
          bundling: {
            format: lambdaNodejs.OutputFormat.ESM,
            target: 'node24',
            minify: true,
            sourceMap: false,
            forceDockerBundling: false,
            bundleAwsSDK: true,
            externalModules: [],
            mainFields: ['module', 'main'],
          },
        });
      } else {
        // Sibling backend/ workspace may not install esbuild in its own node_modules;
        // bundle in-process with infra's esbuild so offline synth works without Docker.
        const bundledCode = lambda.Code.fromAsset(path.dirname(entryPath), {
          assetHashType: cdk.AssetHashType.OUTPUT,
          bundling: {
            image: lambda.Runtime.NODEJS_24_X.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                esbuild.buildSync({
                  entryPoints: [entryPath],
                  absWorkingDir: projectRoot,
                  bundle: true,
                  platform: 'node',
                  target: 'node24',
                  format: 'esm',
                  minify: true,
                  sourcemap: false,
                  external: [],
                  mainFields: ['module', 'main'],
                  outfile: path.join(outputDir, 'index.mjs'),
                });
                return true;
              },
            },
          },
        });
        this.apiFunction = new lambdaNodejs.NodejsFunction(this, 'ApiFunction', {
          ...sharedLambdaProps,
          code: bundledCode,
          handler: 'index.handler',
        });
      }
    }

    this.apiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AppTableReadWrite',
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
          'dynamodb:Query',
        ],
        resources: [this.table.tableArn, `${this.table.tableArn}/index/GSI1`],
      }),
    );

    this.apiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'MediaBucketObjects',
        effect: iam.Effect.ALLOW,
        actions: [
          's3:GetObject',
          's3:PutObject',
          's3:DeleteObject',
        ],
        resources: [`${this.mediaBucket.bucketArn}/media/*`],
      }),
    );

    if (props.openAiSecretArn) {
      const { openAiSecretArn, dailyUserLimit, dailyBudgetCents, maxCostCents } = props;
      const prefix = `arn:aws:secretsmanager:${this.region}:${this.account}:secret:video-storyteller/${props.stage}/openai-`;
      if (
        !openAiSecretArn.startsWith(prefix) ||
        !/^[A-Za-z0-9]{6}$/.test(openAiSecretArn.slice(prefix.length))
      ) {
        throw Error('Invalid OpenAI secret ARN for this stage, account or region.');
      }
      if (
        ![dailyUserLimit, dailyBudgetCents, maxCostCents].every(
          (n) => Number.isSafeInteger(n) && n! > 0,
        ) ||
        maxCostCents! > dailyBudgetCents!
      ) {
        throw Error('Set positive generation limits and a budget covering at least one image.');
      }
      const queue = new sqs.Queue(this, 'ImageQueue', {
        visibilityTimeout: cdk.Duration.minutes(30),
        retentionPeriod: cdk.Duration.hours(1),
        enforceSSL: true,
      });
      queue.grantSendMessages(this.apiFunction);
      this.apiFunction.addEnvironment('IMAGE_GENERATION_QUEUE_URL', queue.queueUrl);
      this.apiFunction.addEnvironment('IMAGE_GENERATION_DAILY_USER_LIMIT', String(dailyUserLimit));
      this.apiFunction.addEnvironment(
        'IMAGE_GENERATION_DAILY_BUDGET_CENTS',
        String(dailyBudgetCents),
      );
      this.apiFunction.addEnvironment('IMAGE_GENERATION_MAX_COST_CENTS', String(maxCostCents));
      const entry = path.join(path.dirname(resolveDefaultApiEntry()), 'imageWorker.ts');
      const code =
        props.apiCode ??
        lambda.Code.fromAsset(path.dirname(entry), {
          assetHashType: cdk.AssetHashType.OUTPUT,
          bundling: {
            image: lambda.Runtime.NODEJS_24_X.bundlingImage,
            local: {
              tryBundle(outputDir: string) {
                esbuild.buildSync({
                  entryPoints: [entry],
                  bundle: true,
                  platform: 'node',
                  target: 'node24',
                  format: 'cjs',
                  minify: true,
                  outfile: path.join(outputDir, 'index.js'),
                });
                return true;
              },
            },
          },
        });
      const worker = new lambda.Function(this, 'ImageWorker', {
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        handler: 'index.handler',
        code,
        memorySize: 1024,
        timeout: cdk.Duration.minutes(5),
        environment: {
          TABLE_NAME: this.table.tableName,
          MEDIA_BUCKET_NAME: this.mediaBucket.bucketName,
          OPENAI_SECRET_ARN: openAiSecretArn,
        },
      });
      worker.addEventSource(new SqsEventSource(queue, { batchSize: 1 }));
      worker.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: [openAiSecretArn],
        }),
      );
      worker.addToRolePolicy(
        new iam.PolicyStatement({
          actions: [
            'dynamodb:GetItem',
            'dynamodb:PutItem',
            'dynamodb:UpdateItem',
            'dynamodb:DeleteItem',
          ],
          resources: [this.table.tableArn],
        }),
      );
      worker.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
          resources: [this.mediaBucket.bucketArn + '/media/*'],
        }),
      );
    }

    this.httpApi.addRoutes({
      path: '/api/{proxy+}',
      methods: [apigwv2.HttpMethod.ANY],
      integration: new HttpLambdaIntegration(
        'ApiLambdaIntegration',
        this.apiFunction,
      ),
    });

    new cdk.CfnOutput(this, 'DistributionUrl', {
      value: distributionOrigin,
    });
    new cdk.CfnOutput(this, 'DistributionId', {
      value: this.distribution.distributionId,
    });
    new cdk.CfnOutput(this, 'FrontendBucketName', {
      value: this.frontendBucket.bucketName,
    });
    new cdk.CfnOutput(this, 'MediaBucketName', {
      value: this.mediaBucket.bucketName,
    });
    new cdk.CfnOutput(this, 'ApiEndpoint', {
      value: this.httpApi.apiEndpoint,
    });
    new cdk.CfnOutput(this, 'TableName', {
      value: this.table.tableName,
    });
    new cdk.CfnOutput(this, 'CognitoUserPoolId', {
      value: this.userPool.userPoolId,
    });
    new cdk.CfnOutput(this, 'CognitoClientId', {
      value: this.userPoolClient.userPoolClientId,
    });
    new cdk.CfnOutput(this, 'CognitoDomainUrl', {
      value: this.userPoolDomain.baseUrl(),
    });

  }
}
