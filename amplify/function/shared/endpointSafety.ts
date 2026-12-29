/**
 * Endpoint safety for admin-entered model URLs (story A2).
 *
 * An admin may point an OpenAI-compatible endpoint at any public HTTPS URL
 * (OpenRouter, an on-prem model behind its public Cloudflare tunnel hostname).
 * These checks keep that URL from reaching the backend's own network or the
 * cloud metadata service:
 *
 * - When saving: HTTPS on port 443, no user info, and the host's A and AAAA
 *   records must all be public addresses (checkEndpointUrl + checkHostResolvesPublic).
 * - At request time: the request goes through node:https with a DNS lookup that
 *   refuses any non-public address. The socket connects only to an address that
 *   lookup returned, so a DNS rebind between save and request fails.
 * - A redirect is a failure and is never followed; the response size is capped.
 *
 * Vertex AI and Gemini calls do not use this path.
 */
import { promises as dnsPromises, lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';

export type EndpointErrorType =
  | 'invalid_url'
  | 'blocked_address'
  | 'dns_error'
  | 'timeout'
  | 'redirect'
  | 'response_too_large'
  | 'tls_error'
  | 'connection_error';

/** A safe failure: carries only a fixed error type, never a URL, body or key. */
export class EndpointSafetyError extends Error {
  constructor(public readonly errorType: EndpointErrorType) {
    super(errorType);
    this.name = 'EndpointSafetyError';
  }
}

/* ------------------------------------------------------------------ */
/* Addresses                                                           */
/* ------------------------------------------------------------------ */

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, includes the metadata address 169.254.169.254
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments (includes 192.0.0.192 metadata on some clouds)
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes 255.255.255.255
];

function isBlockedV4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4ToInt(base) & mask);
  });
}

/** Expand an IPv6 address to eight 16-bit groups. Handles an embedded IPv4 tail. */
function ipv6Groups(ip: string): number[] | null {
  let address = ip.toLowerCase();
  const zone = address.indexOf('%');
  if (zone >= 0) address = address.slice(0, zone);
  let tail: number[] = [];
  const lastColon = address.lastIndexOf(':');
  const last = address.slice(lastColon + 1);
  if (last.includes('.')) {
    if (isIP(last) !== 4) return null;
    const v4 = ipv4ToInt(last);
    tail = [v4 >>> 16, v4 & 0xffff];
    address = `${address.slice(0, lastColon + 1)}0:0`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...new Array(Math.max(0, fill)).fill(0), ...rest];
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  if (tail.length) groups.splice(6, 2, ...tail);
  return groups;
}

function embeddedV4(groups: number[], at: number): string {
  return [groups[at] >> 8, groups[at] & 0xff, groups[at + 1] >> 8, groups[at + 1] & 0xff].join('.');
}

function isBlockedV6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return true; // unparseable: refuse
  const allZeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (allZeroTo(8)) return true; // ::
  if (allZeroTo(7) && g[7] === 1) return true; // ::1
  if (allZeroTo(5) && g[5] === 0xffff) return isBlockedV4(embeddedV4(g, 6)); // ::ffff:a.b.c.d
  if (allZeroTo(6)) return true; // ::a.b.c.d (deprecated compatible)
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return true; // discard 100::/64
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo 2001::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2002) return true; // 6to4, embeds an IPv4 address
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7, includes fd00:ec2::254 metadata
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local (deprecated) fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** True when the address is not a public unicast address. Non-IPs are refused. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedV4(address);
  if (family === 6) return isBlockedV6(address);
  return true;
}

/* ------------------------------------------------------------------ */
/* URLs                                                                */
/* ------------------------------------------------------------------ */

export type UrlCheck = { ok: true; url: URL; hostname: string } | { ok: false; errorType: 'invalid_url' | 'blocked_address'; message: string };

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa', '.in-addr.arpa', '.ip6.arpa'];

/**
 * The checks that need no DNS: HTTPS, port 443, no user info, and a host that
 * is not a private literal address or a local-only name. The WHATWG parser
 * normalises odd IPv4 spellings (decimal, octal, hex) to dotted form first.
 */
export function checkEndpointUrl(raw: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    return { ok: false, errorType: 'invalid_url', message: 'URL is not valid' };
  }
  if (url.protocol !== 'https:') return { ok: false, errorType: 'invalid_url', message: 'URL must use HTTPS' };
  if (url.username || url.password) return { ok: false, errorType: 'invalid_url', message: 'URL must not contain user info' };
  if (url.port && url.port !== '443') return { ok: false, errorType: 'invalid_url', message: 'URL must use the standard HTTPS port (443)' };
  if (url.hash) return { ok: false, errorType: 'invalid_url', message: 'URL must not contain a fragment' };

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!hostname) return { ok: false, errorType: 'invalid_url', message: 'URL has no host' };
  if (isIP(hostname)) {
    return isBlockedAddress(hostname)
      ? { ok: false, errorType: 'blocked_address', message: 'URL points at a private, local or reserved address' }
      : { ok: true, url, hostname };
  }
  if (!hostname.includes('.') || hostname === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return { ok: false, errorType: 'blocked_address', message: 'URL host must be a public DNS name' };
  }
  return { ok: true, url, hostname };
}

export type Resolver = {
  resolve4: (hostname: string) => Promise<string[]>;
  resolve6: (hostname: string) => Promise<string[]>;
};

const systemResolver: Resolver = {
  resolve4: (hostname) => dnsPromises.resolve4(hostname),
  resolve6: (hostname) => dnsPromises.resolve6(hostname),
};

const NO_RECORDS = new Set(['ENODATA', 'ENOTFOUND', 'ENORECORDS']);

/**
 * Save-time check: query A and AAAA separately and refuse the host if it has
 * none, or if any record is not a public address.
 */
export async function checkHostResolvesPublic(
  hostname: string,
  resolver: Resolver = systemResolver,
): Promise<{ ok: true; addresses: string[] } | { ok: false; errorType: 'blocked_address' | 'dns_error'; message: string }> {
  if (isIP(hostname)) {
    return isBlockedAddress(hostname)
      ? { ok: false, errorType: 'blocked_address', message: 'URL points at a private, local or reserved address' }
      : { ok: true, addresses: [hostname] };
  }
  const query = async (fn: (h: string) => Promise<string[]>) => {
    try {
      return await fn(hostname);
    } catch (error) {
      const code = (error as { code?: string })?.code || '';
      if (NO_RECORDS.has(code)) return [];
      throw new EndpointSafetyError('dns_error');
    }
  };
  let addresses: string[];
  try {
    const [v4, v6] = await Promise.all([query(resolver.resolve4), query(resolver.resolve6)]);
    addresses = [...v4, ...v6];
  } catch {
    return { ok: false, errorType: 'dns_error', message: 'Could not look up the URL host' };
  }
  if (!addresses.length) return { ok: false, errorType: 'dns_error', message: 'The URL host has no A or AAAA record' };
  if (addresses.some(isBlockedAddress)) {
    return { ok: false, errorType: 'blocked_address', message: 'The URL host resolves to a private, local or reserved address' };
  }
  return { ok: true, addresses };
}

/* ------------------------------------------------------------------ */
/* Request-time lookup and transport                                   */
/* ------------------------------------------------------------------ */

type LookupFn = (
  hostname: string,
  options: { all: true; family?: number },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

const systemLookup: LookupFn = (hostname, options, callback) => dnsLookup(hostname, options, callback);

/**
 * A `lookup` for node:https that returns only public addresses. Every address
 * the resolver returns must be public, or the whole lookup fails; the socket
 * then connects to one of exactly these addresses. Node calls it with
 * `{ all: true }` when it tries several addresses (autoSelectFamily), and
 * without `all` otherwise; both callback shapes are supported.
 * `isBlocked` is replaceable for tests only.
 */
export function createSafeLookup(resolve: LookupFn = systemLookup, isBlocked: (address: string) => boolean = isBlockedAddress) {
  return (
    hostname: string,
    options: { family?: number | string; all?: boolean } | number | undefined,
    callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
    const opts = typeof options === 'number' ? { family: options } : options || {};
    const family = opts.family === 'IPv4' ? 4 : opts.family === 'IPv6' ? 6 : Number(opts.family) || 0;
    const literal = isIP(hostname);
    const done = (addresses: LookupAddress[]) => {
      if (!addresses.length || addresses.some((entry) => isBlocked(entry.address))) {
        const error = new EndpointSafetyError('blocked_address') as NodeJS.ErrnoException;
        error.code = 'EBLOCKEDADDRESS';
        callback(error, opts.all ? [] : '', undefined);
        return;
      }
      if (opts.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    };
    if (literal) {
      done([{ address: hostname, family: literal }]);
      return;
    }
    resolve(hostname, { all: true, ...(family ? { family } : {}) }, (error, addresses) => {
      if (error) {
        callback(error, opts.all ? [] : '', undefined);
        return;
      }
      done(addresses || []);
    });
  };
}

export type PostResult = { status: number; text: string };

export type PostOptions = {
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxBytes: number;
};

export type Transport = (url: URL, options: PostOptions) => Promise<PostResult>;

type RequestFn = (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

const TLS_ERROR = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|HOSTNAME/i;

/**
 * POST over HTTPS with the safe lookup. A 3xx response is a failure (the
 * Location header is never read), and a body over maxBytes aborts the request.
 * `requestFn` and `lookup` are injectable for tests only.
 */
export function createHttpsTransport(lookup = createSafeLookup(), requestFn: RequestFn = httpsRequest as RequestFn): Transport {
  return (url, options) =>
    new Promise<PostResult>((resolve, reject) => {
      let settled = false;
      const fail = (error: EndpointSafetyError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.destroy();
        reject(error);
      };
      const request = requestFn(
        {
          protocol: url.protocol,
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers: { ...options.headers, 'Content-Length': Buffer.byteLength(options.body).toString() },
          lookup: lookup as unknown as RequestOptions['lookup'],
          agent: false,
        },
        (response) => {
          const status = response.statusCode || 0;
          if (status >= 300 && status < 400) {
            response.resume();
            fail(new EndpointSafetyError('redirect'));
            return;
          }
          const declared = Number(response.headers['content-length']);
          if (Number.isFinite(declared) && declared > options.maxBytes) {
            response.resume();
            fail(new EndpointSafetyError('response_too_large'));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > options.maxBytes) {
              fail(new EndpointSafetyError('response_too_large'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ status, text: Buffer.concat(chunks).toString('utf8') });
          });
          response.on('error', () => fail(new EndpointSafetyError('connection_error')));
        },
      );
      const timer = setTimeout(() => fail(new EndpointSafetyError('timeout')), Math.max(0, options.timeoutMs));
      request.on('error', (error: NodeJS.ErrnoException) => {
        if (error instanceof EndpointSafetyError) return fail(error);
        if (error?.code === 'EBLOCKEDADDRESS') return fail(new EndpointSafetyError('blocked_address'));
        if (['ENOTFOUND', 'EAI_AGAIN', 'ENODATA'].includes(error?.code || '')) return fail(new EndpointSafetyError('dns_error'));
        if (TLS_ERROR.test(error?.code || '') || TLS_ERROR.test(error?.message || '')) return fail(new EndpointSafetyError('tls_error'));
        fail(new EndpointSafetyError('connection_error'));
      });
      request.end(options.body);
    });
}

let transport: Transport = createHttpsTransport();

/** Tests only: replace the network transport. URL checks still run first. */
export function setEndpointTransportForTests(next: Transport | null): void {
  transport = next || createHttpsTransport();
}

/**
 * POST JSON to an admin-entered endpoint URL. Runs the URL checks, then the
 * transport (whose DNS lookup refuses non-public addresses).
 */
export async function safePostJson(rawUrl: string, options: PostOptions): Promise<PostResult> {
  const check = checkEndpointUrl(rawUrl);
  if (!check.ok) throw new EndpointSafetyError(check.errorType);
  return transport(check.url, options);
}

/** "2xx", "4xx" ... for the test button; null when no response arrived. */
export function statusClass(status: number | null | undefined): string | null {
  if (!status || status < 100 || status > 599) return null;
  return `${Math.floor(status / 100)}xx`;
}
