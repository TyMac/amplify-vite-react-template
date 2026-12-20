/**
 * Classify AppSync caller identity for anonymous AI quota enforcement.
 *
 * User Pool requests include claims/sub/issuer.
 * Cognito Identity Pool IAM requests include cognitoIdentityId and
 * cognitoIdentityAuthType. IAM identities also include username, which is the
 * AWS principal and must not be treated as a signed-in User Pool user.
 * API key requests leave identity unpopulated.
 */

export function isAuthenticatedAppSyncRequest(event: { identity?: Record<string, unknown> } | null | undefined): boolean {
  const identity = event?.identity;
  if (!identity) {
    return false;
  }

  const authType = String(identity.cognitoIdentityAuthType ?? "").toLowerCase();
  if (authType === "unauthenticated") {
    return false;
  }

  const isIdentityPoolOrIam = Boolean(
    identity.cognitoIdentityId ||
    identity.cognitoIdentityPoolId ||
    identity.userArn ||
    identity.accountId
  );

  if (isIdentityPoolOrIam) {
    // Signed-in users who call AppSync with identityPool credentials.
    return authType === "authenticated";
  }

  const claims = identity.claims as { sub?: unknown } | undefined;
  const resolverContext = identity.resolverContext as { sub?: unknown } | undefined;

  return Boolean(
    claims?.sub ||
    resolverContext?.sub ||
    (identity.sub && identity.issuer)
  );
}

export function getAnonymousQuotaKey(
  args: { deviceId?: string } | null | undefined,
  event: { identity?: Record<string, unknown> } | null | undefined
): string {
  const deviceId = String(args?.deviceId ?? "").trim().slice(0, 160);
  if (deviceId) {
    return deviceId;
  }

  const cognitoIdentityId = String(event?.identity?.cognitoIdentityId ?? "").trim().slice(0, 160);
  if (cognitoIdentityId) {
    return cognitoIdentityId;
  }

  return "unknown-device";
}
