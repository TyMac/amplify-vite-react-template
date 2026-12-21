// Declare process global for TypeScript in the Lambda bundle.
declare const process: { env: Record<string, string | undefined> };

export const AMPLIFY_RUNTIME_SECRET_PLACEHOLDER = '<value will be resolved during runtime>';

type SsmSecretReader = (secretName: string) => Promise<string>;

type AmplifySsmEnvEntry = {
  path?: string;
  sharedPath?: string;
};

let ssmSecretReaderForTests: SsmSecretReader | null = null;
let inFlightResolution: Promise<string> | null = null;

export function normalizeGooglePlacesApiKey(value: string | undefined): string {
  const trimmed = String(value || '').trim();
  if (!trimmed || trimmed === AMPLIFY_RUNTIME_SECRET_PLACEHOLDER) {
    return '';
  }
  return trimmed;
}

export function isMissingGooglePlacesApiKey(value: string | undefined): boolean {
  return !normalizeGooglePlacesApiKey(value);
}

export function setGooglePlacesSsmSecretReaderForTests(reader: SsmSecretReader | null): void {
  ssmSecretReaderForTests = reader;
  inFlightResolution = null;
}

function parseAmplifySsmEnvConfig(): Record<string, AmplifySsmEnvEntry> {
  const rawConfig = String(process.env.AMPLIFY_SSM_ENV_CONFIG || '').trim();
  if (!rawConfig) {
    return {};
  }

  try {
    const parsed = JSON.parse(rawConfig) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, AmplifySsmEnvEntry>;
  } catch {
    console.error('Failed to parse AMPLIFY_SSM_ENV_CONFIG while resolving GOOGLE_PLACES_API_KEY');
    return {};
  }
}

async function readSecretFromSsmPaths(paths: string[]): Promise<string> {
  const { SSMClient, GetParametersCommand } = await import('@aws-sdk/client-ssm');
  const client = new SSMClient({});

  for (const path of paths) {
    try {
      const response = await client.send(new GetParametersCommand({
        Names: [path],
        WithDecryption: true,
      }));
      const parameter = (response.Parameters || []).find((entry) => entry.Name === path) || response.Parameters?.[0];
      const value = normalizeGooglePlacesApiKey(parameter?.Value);
      if (value) {
        return value;
      }
    } catch (error) {
      console.error('Failed to read Amplify SSM secret for GOOGLE_PLACES_API_KEY', {
        path,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return '';
}

async function readAmplifySsmSecret(secretName: string): Promise<string> {
  if (ssmSecretReaderForTests) {
    return normalizeGooglePlacesApiKey(await ssmSecretReaderForTests(secretName));
  }

  const entry = parseAmplifySsmEnvConfig()[secretName];
  const paths = [entry?.path, entry?.sharedPath]
    .map((path) => String(path || '').trim())
    .filter((path, index, allPaths) => path && allPaths.indexOf(path) === index);

  if (paths.length === 0) {
    return '';
  }

  return readSecretFromSsmPaths(paths);
}

async function resolveGooglePlacesApiKeyUncached(): Promise<string> {
  const directValue = normalizeGooglePlacesApiKey(process.env.GOOGLE_PLACES_API_KEY);
  if (directValue) {
    return directValue;
  }

  const shouldResolveFromSsm =
    Boolean(String(process.env.AMPLIFY_SSM_ENV_CONFIG || '').trim()) ||
    Boolean(ssmSecretReaderForTests);

  if (!shouldResolveFromSsm) {
    return '';
  }

  const resolvedValue = await readAmplifySsmSecret('GOOGLE_PLACES_API_KEY');
  if (resolvedValue) {
    process.env.GOOGLE_PLACES_API_KEY = resolvedValue;
  }
  return resolvedValue;
}

export async function resolveGooglePlacesApiKey(): Promise<string> {
  if (!inFlightResolution) {
    inFlightResolution = resolveGooglePlacesApiKeyUncached().finally(() => {
      inFlightResolution = null;
    });
  }
  return inFlightResolution;
}
