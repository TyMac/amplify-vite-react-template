/**
 * Test helper: send endpointSafety's requests to globalThis.fetch (which the
 * test scripts fake) instead of the network. The URL checks in safePostJson
 * still run first. The real transport is tested in test-endpoint-safety.ts.
 */
import { EndpointSafetyError, setEndpointTransportForTests } from "../../amplify/function/shared/endpointSafety.ts";

export function installFetchTransport(onCall?: (url: string) => void): void {
  setEndpointTransportForTests(async (url, options) => {
    onCall?.(url.toString());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new EndpointSafetyError("timeout")), options.timeoutMs);
    try {
      const response = await globalThis.fetch(url.toString(), {
        method: "POST",
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) throw new EndpointSafetyError("redirect");
      const text = await response.text();
      if (text.length > options.maxBytes) throw new EndpointSafetyError("response_too_large");
      return { status: response.status, text };
    } catch (error) {
      if (controller.signal.aborted) throw new EndpointSafetyError("timeout");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  });
}
