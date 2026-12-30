import { defineBackend } from "@aws-amplify/backend";
import { PolicyStatement, Effect } from "aws-cdk-lib/aws-iam";
import { Aws, RemovalPolicy, Stack } from "aws-cdk-lib";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { CfnUserPoolDomain } from "aws-cdk-lib/aws-cognito";
import { auth } from "./auth/resource";
import { data } from "./data/resource";
import { geminiApi } from "./function/gemini-api/resource";
import { coffeeShops } from "./function/coffee-shops/resource";
import { modelAdmin } from "./function/model-admin/resource";
import { storage } from "./storage/resource";

const backend = defineBackend({
  auth,
  data,
  geminiApi,
  coffeeShops,
  modelAdmin,
  storage,
});

// The previous AppSync DefaultApiKey expired and was deleted by AppSync, so
// CloudFormation cannot update logical ID amplifyDataGraphQLAPIDefaultApiKey1C8ED374
// in place. Override to a static new logical ID so deploy creates a fresh key
// and keeps that key stable across later deploys.
backend.data.resources.cfnResources.cfnApiKey?.overrideLogicalId("DefaultApiKey20261220");

// Amplify Gen 2 enables Cognito Identity Pool guest access by default.
// Keep it explicit so logged-out clients can use identityPool instead of
// a static AppSync API key.
const { cfnIdentityPool } = backend.auth.resources.cfnResources;
cfnIdentityPool.allowUnauthenticatedIdentities = true;

// Configure DynamoDB Tables
const chatSessionTable =
  backend.data.resources.cfnResources.amplifyDynamoDbTables["ChatSession"];
chatSessionTable.pointInTimeRecoveryEnabled = true;

const aiUsageLimitTable =
  backend.data.resources.cfnResources.amplifyDynamoDbTables["AiUsageLimit"];
aiUsageLimitTable.pointInTimeRecoveryEnabled = true;
aiUsageLimitTable.timeToLiveAttribute = {
  attributeName: "expiresAt",
  enabled: true,
};
const aiUsageLimitL2Table = backend.data.resources.tables["AiUsageLimit"];

// Grant Lambda permission to call STS (needed for Workload Identity Federation)
// The Lambda will use its execution role credentials to authenticate to GCP
backend.geminiApi.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["sts:AssumeRole", "sts:GetCallerIdentity"],
    resources: ["*"],
  }),
);

// Custom Cognito Domain (branch-specific via Amplify env vars)
// Set COGNITO_CUSTOM_DOMAIN and COGNITO_CERT_ARN per branch in Amplify console
const cognitoCustomDomain = process.env.COGNITO_CUSTOM_DOMAIN;
const cognitoCertArn = process.env.COGNITO_CERT_ARN;

if (cognitoCustomDomain && cognitoCertArn) {
  const authStack = Stack.of(backend.auth.resources.userPool);
  new CfnUserPoolDomain(authStack, 'CustomCognitoDomain', {
    domain: cognitoCustomDomain,
    userPoolId: backend.auth.resources.userPool.userPoolId,
    customDomainConfig: {
      certificateArn: cognitoCertArn,
    },
  });
}

// Grant Gemini Lambda access to the storage bucket
backend.storage.resources.bucket.grantReadWrite(
  backend.geminiApi.resources.lambda,
);

// Add bucket name to Lambda environment variables
// @ts-ignore
backend.geminiApi.resources.lambda.addEnvironment(
  "STORAGE_BUCKET_NAME",
  backend.storage.resources.bucket.bucketName,
);

// Add anonymous AI usage limit table name to Lambda environment variables
// @ts-ignore
backend.geminiApi.resources.lambda.addEnvironment(
  "AI_USAGE_LIMIT_TABLE_NAME",
  aiUsageLimitL2Table.tableName,
);

// Grant Gemini Lambda access to update anonymous AI usage counters
backend.geminiApi.resources.lambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
    resources: [aiUsageLimitL2Table.tableArn],
  }),
);

// ============================================
// AI model endpoint settings (story A1)
// ============================================
// Both tables live in the data stack, next to the two Lambdas that use them.
// AppSync has no data source for either table: only the admin resolver and
// the chat Lambda can read the settings, and only admins (through the admin
// resolver) can read the audit log. No key or header value is stored in them.
const modelRoutingStack = Stack.of(backend.geminiApi.resources.lambda);

const modelRoutingTable = new Table(modelRoutingStack, "ModelRoutingSettings", {
  partitionKey: { name: "route", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
  removalPolicy: RemovalPolicy.RETAIN,
});

const modelRoutingAuditTable = new Table(modelRoutingStack, "ModelRoutingAudit", {
  partitionKey: { name: "scope", type: AttributeType.STRING },
  sortKey: { name: "sk", type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST,
  pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
  removalPolicy: RemovalPolicy.RETAIN,
});

// Endpoint keys: SSM SecureString parameters (standard tier) under one
// prefix per backend. The admin Lambda can write and delete them but not read
// them; the chat Lambda can read them but not write them.
const modelEndpointSecretPrefix = `/barizta/model-endpoints/${modelRoutingTable.tableName}`;
const modelEndpointSecretArn = `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${modelEndpointSecretPrefix}/*`;

const chatLambda = backend.geminiApi.resources.lambda as LambdaFunction;
chatLambda.addEnvironment("MODEL_ROUTING_TABLE_NAME", modelRoutingTable.tableName);
chatLambda.addEnvironment("MODEL_ENDPOINT_SECRET_PREFIX", modelEndpointSecretPrefix);
// The admin test button (story A2) runs in this Lambda and re-checks the admin group claim.
chatLambda.addEnvironment("USER_POOL_ID", backend.auth.resources.userPool.userPoolId);
chatLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:GetItem"],
    resources: [modelRoutingTable.tableArn],
  }),
);
chatLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["ssm:GetParameters", "ssm:GetParameter"],
    resources: [modelEndpointSecretArn],
  }),
);

const adminLambda = backend.modelAdmin.resources.lambda as LambdaFunction;
adminLambda.addEnvironment("MODEL_ROUTING_TABLE_NAME", modelRoutingTable.tableName);
adminLambda.addEnvironment("MODEL_ROUTING_AUDIT_TABLE_NAME", modelRoutingAuditTable.tableName);
adminLambda.addEnvironment("MODEL_ENDPOINT_SECRET_PREFIX", modelEndpointSecretPrefix);
adminLambda.addEnvironment("USER_POOL_ID", backend.auth.resources.userPool.userPoolId);
adminLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:ConditionCheckItem"],
    resources: [modelRoutingTable.tableArn],
  }),
);
adminLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["dynamodb:PutItem", "dynamodb:Query"],
    resources: [modelRoutingAuditTable.tableArn],
  }),
);
adminLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["ssm:PutParameter", "ssm:DeleteParameter"],
    resources: [modelEndpointSecretArn],
  }),
);
// DescribeParameters returns names and descriptions only (never values) and
// can't be limited to a path in IAM.
adminLambda.addToRolePolicy(
  new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["ssm:DescribeParameters"],
    resources: ["*"],
  }),
);
