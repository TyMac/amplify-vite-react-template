import assert from "node:assert/strict";
import {
  getAnonymousQuotaKey,
  isAuthenticatedAppSyncRequest,
} from "../amplify/function/gemini-api/requestAuth.ts";

assert.equal(isAuthenticatedAppSyncRequest({ identity: undefined }), false);
assert.equal(isAuthenticatedAppSyncRequest({}), false);

assert.equal(
  isAuthenticatedAppSyncRequest({
    identity: {
      sub: "user-pool-sub",
      issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example",
      username: "barista-user",
      claims: { sub: "user-pool-sub" },
    },
  }),
  true
);

assert.equal(
  isAuthenticatedAppSyncRequest({
    identity: {
      accountId: "123456789012",
      cognitoIdentityPoolId: "us-east-1:pool",
      cognitoIdentityId: "us-east-1:guest-id",
      username: "AROAJGUESTROLE:CognitoIdentityCredentials",
      userArn: "arn:aws:sts::123456789012:assumed-role/guest/CognitoIdentityCredentials",
      cognitoIdentityAuthType: "unauthenticated",
    },
  }),
  false
);

assert.equal(
  isAuthenticatedAppSyncRequest({
    identity: {
      accountId: "123456789012",
      cognitoIdentityId: "us-east-1:signed-in-id",
      username: "AROAJAUTHROLE:CognitoIdentityCredentials",
      userArn: "arn:aws:sts::123456789012:assumed-role/auth/CognitoIdentityCredentials",
      cognitoIdentityAuthType: "authenticated",
    },
  }),
  true
);

assert.equal(
  isAuthenticatedAppSyncRequest({
    identity: {
      accountId: "123456789012",
      username: "appsync-iam-user",
      userArn: "arn:aws:iam::123456789012:user/appsync",
    },
  }),
  false
);

assert.equal(
  getAnonymousQuotaKey({ deviceId: " web-device " }, { identity: { cognitoIdentityId: "guest-id" } }),
  "web-device"
);
assert.equal(
  getAnonymousQuotaKey({}, { identity: { cognitoIdentityId: "guest-id" } }),
  "guest-id"
);
assert.equal(getAnonymousQuotaKey({}, {}), "unknown-device");

console.log("guest auth identity checks passed");
