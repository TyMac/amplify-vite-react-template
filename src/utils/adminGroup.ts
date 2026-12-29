import { useEffect, useState } from "react";
import { fetchAuthSession } from "aws-amplify/auth";

/**
 * True when the signed-in user's access token carries the Cognito "admin"
 * group. This only decides what the web app shows; every admin API call is
 * checked again by AppSync and the admin Lambda.
 */
export async function isCurrentUserAdmin(): Promise<boolean> {
  try {
    const session = await fetchAuthSession();
    const groups = session.tokens?.accessToken?.payload?.["cognito:groups"];
    return Array.isArray(groups) && groups.map(String).includes("admin");
  } catch {
    return false;
  }
}

/** null while checking, then true or false. Always false when not enabled. */
export function useIsAdmin(enabled = true): boolean | null {
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    isCurrentUserAdmin().then((value) => {
      if (!cancelled) setIsAdmin(value);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return enabled ? isAdmin : false;
}
