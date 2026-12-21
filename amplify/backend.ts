import { defineBackend } from "@aws-amplify/backend";
import { PolicyStatement, Effect } from "aws-cdk-lib/aws-iam";
import { Stack } from "aws-cdk-lib";
import { CfnUserPoolDomain } from "aws-cdk-lib/aws-cognito";
import { auth } from "./auth/resource";
import { data } from "./data/resource";
import { geminiApi } from "./function/gemini-api/resource";
import { coffeeShops } from "./function/coffee-shops/resource";
import { storage } from "./storage/resource";

const backend = defineBackend({
  auth,
  data,
  geminiApi,
  coffeeShops,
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
