import { useCallback, useEffect, useMemo, useState } from "react";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "../../amplify/data/resource";
import { useIsAdmin } from "../utils/adminGroup";

/**
 * Admin portal for AI model endpoints (story A1). Visible only to the Cognito
 * "admin" group; the backend checks the group again on every call.
 *
 * Keys are write-only here: the portal sends a key once and then shows only
 * "set" and the last four characters.
 */

type EndpointType = "openai-compatible" | "vertex-openai" | "vertex-gemini";
type SecretKind = "api-key" | "cf-access-client-id" | "cf-access-client-secret";

interface Endpoint {
  id: string;
  name: string;
  type: EndpointType;
  baseUrl?: string;
  modelId: string;
  timeoutMs: number;
  enabled: boolean;
  useCloudflareAccess?: boolean;
  legacySecret?: string;
}

interface Route {
  route: string;
  label: string;
  endpoints: Endpoint[];
  version: number;
  source: "seed" | "table";
  updatedAt?: string;
  updatedBy?: string;
  invalidSavedRow?: boolean;
}

interface SecretStatus {
  set: boolean;
  last4?: string | null;
  setAt?: string | null;
  legacySecret?: string;
}

/** Story A5: the "show the model name in chat" switch. */
interface ShowModelLabelSetting {
  value: boolean;
  version: number;
  saved: boolean;
  updatedAt?: string | null;
  updatedByEmail?: string | null;
}

interface Routing {
  routes: Route[];
  secrets: Record<string, Record<SecretKind, SecretStatus>>;
  showModelLabel?: ShowModelLabelSetting;
  limits: {
    appSyncTimeoutMs: number;
    minTimeoutMs: number;
    maxTimeoutMs: number;
    maxEndpointsPerRoute: number;
    customUrlsEnabled: boolean;
    testButtonEnabled: boolean;
  };
}

interface AuditItem {
  changedAt: string;
  actorSub: string;
  actorEmail?: string;
  action: string;
  route?: string;
  endpointId?: string;
  secretKind?: string;
  oldOrder?: Array<{ id: string; enabled: boolean }>;
  newOrder?: Array<{ id: string; enabled: boolean }>;
  oldValue?: string;
  newValue?: string;
}

const TYPE_LABELS: Record<EndpointType, string> = {
  "openai-compatible": "OpenAI-compatible URL + key",
  "vertex-openai": "Vertex AI (OpenAI-style, e.g. Gemma 4)",
  "vertex-gemini": "Vertex AI Gemini",
};

const SECRET_LABELS: Record<SecretKind, string> = {
  "api-key": "API key",
  "cf-access-client-id": "Cloudflare Access client ID",
  "cf-access-client-secret": "Cloudflare Access client secret",
};

const client = generateClient<Schema>({ authMode: "userPool" });

function errorText(result: { errors?: Array<{ message?: string }> | null }, fallback: string): string {
  return result.errors?.map((e) => e.message).filter(Boolean).join("; ") || fallback;
}

function parseJson<T>(value: unknown): T | null {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export default function AdminModelsPage() {
  const isAdmin = useIsAdmin();
  const [routing, setRouting] = useState<Routing | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Endpoint[]>>({});
  const [audit, setAudit] = useState<AuditItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [routingResult, auditResult] = await Promise.all([
        client.queries.adminGetModelRouting(),
        client.queries.adminListModelRoutingAudit({ limit: 25 }),
      ]);
      const next = parseJson<Routing>(routingResult.data);
      if (!next) throw new Error(errorText(routingResult, "Could not load the model settings."));
      setRouting(next);
      setDrafts(Object.fromEntries(next.routes.map((r) => [r.route, r.endpoints.map((e) => ({ ...e }))])));
      setAudit(parseJson<{ items: AuditItem[] }>(auditResult.data)?.items ?? []);
    } catch (error) {
      setMessage({ kind: "error", text: error instanceof Error ? error.message : "Could not load the model settings." });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  if (isAdmin === null) {
    return <div className="p-6 text-sm text-base-content/60">Checking access…</div>;
  }
  if (!isAdmin) {
    return (
      <div className="max-w-xl mx-auto p-6">
        <h1 className="text-xl font-light mb-2">Not available</h1>
        <p className="text-sm text-base-content/70">This page is only for Barizta admins.</p>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-6 space-y-6">
      <header>
        <h1 className="text-2xl font-light tracking-wide">AI model endpoints</h1>
        <p className="text-sm text-base-content/70 mt-1">
          Each route tries its enabled endpoints in order: primary first, then the fallbacks. Changes reach the chat
          service within about a minute. Timeouts on a route must add up to under{" "}
          {((routing?.limits.appSyncTimeoutMs ?? 30000) / 1000).toFixed(0)} seconds.
        </p>
      </header>

      {message && (
        <div role="status" className={`alert ${message.kind === "ok" ? "alert-success" : "alert-error"} text-sm`}>
          <span>{message.text}</span>
          <button className="btn btn-ghost btn-xs" onClick={() => setMessage(null)}>Dismiss</button>
        </div>
      )}

      {loading && !routing && <div className="text-sm text-base-content/60">Loading…</div>}

      {routing?.showModelLabel && (
        <ShowModelLabelSwitch
          setting={routing.showModelLabel}
          onDone={async (text, ok) => {
            setMessage({ kind: ok ? "ok" : "error", text });
            if (ok) await load();
          }}
        />
      )}

      {routing?.routes.map((route) => (
        <RouteEditor
          key={route.route}
          route={route}
          draft={drafts[route.route] ?? []}
          limits={routing.limits}
          onChange={(endpoints) => setDrafts((d) => ({ ...d, [route.route]: endpoints }))}
          onReset={() => setDrafts((d) => ({ ...d, [route.route]: route.endpoints.map((e) => ({ ...e })) }))}
          onSaved={async (text) => {
            setMessage({ kind: "ok", text });
            await load();
          }}
          onError={(text) => setMessage({ kind: "error", text })}
        />
      ))}

      {routing && (
        <KeysPanel
          routing={routing}
          onDone={async (text, ok) => {
            setMessage({ kind: ok ? "ok" : "error", text });
            if (ok) await load();
          }}
        />
      )}

      {routing && <AuditPanel items={audit} />}
    </div>
  );
}

function RouteEditor(props: {
  route: Route;
  draft: Endpoint[];
  limits: Routing["limits"];
  onChange: (endpoints: Endpoint[]) => void;
  onReset: () => void;
  onSaved: (text: string) => Promise<void>;
  onError: (text: string) => void;
}) {
  const { route, draft, limits, onChange } = props;
  const [saving, setSaving] = useState(false);
  const enabledTotal = useMemo(() => draft.filter((e) => e.enabled).reduce((sum, e) => sum + (Number(e.timeoutMs) || 0), 0), [draft]);
  const overBudget = enabledTotal >= limits.appSyncTimeoutMs;
  const dirty = JSON.stringify(draft) !== JSON.stringify(route.endpoints);

  const update = (index: number, patch: Partial<Endpoint>) =>
    onChange(draft.map((e, i) => (i === index ? { ...e, ...patch } : e)));
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= draft.length) return;
    const next = [...draft];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };
  const swapPrimaryAndFallback = () => move(0, 1);

  const save = async () => {
    setSaving(true);
    try {
      const result = await client.mutations.adminSaveModelRoute({
        route: route.route,
        endpoints: JSON.stringify(draft),
        expectedVersion: route.version,
      });
      if (!result.data) throw new Error(errorText(result, "Not saved."));
      await props.onSaved(`${route.label} saved.`);
    } catch (error) {
      props.onError(error instanceof Error ? error.message : "Not saved.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card bg-base-100 border border-base-200 shadow-sm">
      <div className="card-body p-4 sm:p-5 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="card-title text-lg font-medium">{route.label}</h2>
          <div className="flex items-center gap-2 text-xs">
            <span className={`badge ${route.source === "seed" ? "badge-ghost" : "badge-outline"}`}>
              {route.source === "seed" ? "Default order (not saved yet)" : `Saved, version ${route.version}`}
            </span>
            {route.invalidSavedRow && <span className="badge badge-warning">Saved row unreadable: using the default</span>}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="table table-sm">
            <thead>
              <tr>
                <th>#</th>
                <th>Name / ID</th>
                <th>Type</th>
                <th>Model ID</th>
                <th>Timeout (ms)</th>
                <th>On</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {draft.map((endpoint, index) => (
                <tr key={`${endpoint.id}-${index}`} className={endpoint.enabled ? "" : "opacity-50"}>
                  <td>{index === 0 ? "Primary" : `Fallback ${index}`}</td>
                  <td>
                    <input
                      className="input input-bordered input-xs w-40"
                      value={endpoint.name}
                      maxLength={60}
                      aria-label="Endpoint name"
                      onChange={(e) => update(index, { name: e.target.value })}
                    />
                    <div className="text-xs text-base-content/50 mt-0.5">{endpoint.id}</div>
                  </td>
                  <td className="text-xs">
                    {TYPE_LABELS[endpoint.type]}
                    {endpoint.baseUrl && <div className="text-base-content/50 break-all">{endpoint.baseUrl}</div>}
                  </td>
                  <td>
                    <input
                      className="input input-bordered input-xs w-56"
                      value={endpoint.modelId}
                      maxLength={120}
                      aria-label="Model ID"
                      onChange={(e) => update(index, { modelId: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      className="input input-bordered input-xs w-24"
                      value={endpoint.timeoutMs}
                      min={limits.minTimeoutMs}
                      max={limits.maxTimeoutMs}
                      step={500}
                      aria-label="Timeout in milliseconds"
                      onChange={(e) => update(index, { timeoutMs: Number(e.target.value) })}
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      className="toggle toggle-sm"
                      checked={endpoint.enabled}
                      aria-label="Enabled"
                      onChange={(e) => update(index, { enabled: e.target.checked })}
                    />
                  </td>
                  <td className="whitespace-nowrap">
                    <button className="btn btn-ghost btn-xs" disabled={index === 0} onClick={() => move(index, -1)} aria-label="Move up">↑</button>
                    <button className="btn btn-ghost btn-xs" disabled={index === draft.length - 1} onClick={() => move(index, 1)} aria-label="Move down">↓</button>
                    <button
                      className="btn btn-ghost btn-xs text-error"
                      disabled={draft.length <= 1}
                      onClick={() => onChange(draft.filter((_, i) => i !== index))}
                      aria-label="Remove"
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <AddEndpointForm limits={limits} existing={draft} onAdd={(endpoint) => onChange([...draft, endpoint])} />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={`text-sm ${overBudget ? "text-error" : "text-base-content/70"}`}>
            Enabled timeouts: {(enabledTotal / 1000).toFixed(1)} s of {(limits.appSyncTimeoutMs / 1000).toFixed(0)} s
          </span>
          <div className="flex gap-2">
            <button className="btn btn-sm btn-ghost" disabled={draft.length < 2} onClick={swapPrimaryAndFallback}>
              Swap primary and first fallback
            </button>
            <button className="btn btn-sm btn-ghost" disabled={!dirty || saving} onClick={props.onReset}>Undo changes</button>
            <button className="btn btn-sm btn-primary" disabled={!dirty || saving || overBudget} onClick={save}>
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

function AddEndpointForm(props: { limits: Routing["limits"]; existing: Endpoint[]; onAdd: (endpoint: Endpoint) => void }) {
  const { limits, existing } = props;
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<EndpointType>("vertex-gemini");
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [modelId, setModelId] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [timeoutMs, setTimeoutMs] = useState(5000);
  const [useCloudflareAccess, setUseCloudflareAccess] = useState(false);

  if (existing.length >= limits.maxEndpointsPerRoute) return null;
  if (!open) {
    return (
      <div>
        <button className="btn btn-xs btn-outline" onClick={() => setOpen(true)}>Add endpoint</button>
      </div>
    );
  }

  const idValid = /^[a-z0-9][a-z0-9-]{0,39}$/.test(id) && !existing.some((e) => e.id === id);
  const add = () => {
    props.onAdd({
      id,
      name: name || id,
      type,
      modelId,
      timeoutMs,
      enabled: true,
      ...(type === "openai-compatible" ? { baseUrl, ...(useCloudflareAccess ? { useCloudflareAccess: true } : {}) } : {}),
    });
    setOpen(false);
    setId("");
    setName("");
    setModelId("");
  };

  return (
    <div className="border border-base-200 rounded-lg p-3 grid gap-2 sm:grid-cols-3 text-sm">
      <label className="form-control">
        <span className="label-text text-xs">Type</span>
        <select className="select select-bordered select-xs" value={type} onChange={(e) => setType(e.target.value as EndpointType)}>
          {(Object.keys(TYPE_LABELS) as EndpointType[]).map((t) => (
            <option key={t} value={t}>{TYPE_LABELS[t]}</option>
          ))}
        </select>
      </label>
      <label className="form-control">
        <span className="label-text text-xs">ID (lowercase, digits, hyphens)</span>
        <input className="input input-bordered input-xs" value={id} onChange={(e) => setId(e.target.value.toLowerCase())} />
      </label>
      <label className="form-control">
        <span className="label-text text-xs">Name</span>
        <input className="input input-bordered input-xs" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="form-control">
        <span className="label-text text-xs">Model ID</span>
        <input className="input input-bordered input-xs" value={modelId} maxLength={120} onChange={(e) => setModelId(e.target.value)} />
      </label>
      <label className="form-control">
        <span className="label-text text-xs">Timeout (ms)</span>
        <input type="number" className="input input-bordered input-xs" value={timeoutMs} step={500} onChange={(e) => setTimeoutMs(Number(e.target.value))} />
      </label>
      {type === "openai-compatible" && (
        <label className="form-control">
          <span className="label-text text-xs">URL</span>
          <input
            className="input input-bordered input-xs"
            value={baseUrl}
            maxLength={500}
            placeholder="https://openrouter.ai/api/v1/chat/completions"
            disabled={!limits.customUrlsEnabled}
            onChange={(e) => setBaseUrl(e.target.value.trim())}
          />
          <span className="text-xs text-base-content/60 mt-1">
            The full chat completions URL. HTTPS on a public address only; reach on-prem models by their Cloudflare tunnel hostname.
          </span>
        </label>
      )}
      {type === "openai-compatible" && (
        <label className="label cursor-pointer justify-start gap-2">
          <input type="checkbox" className="checkbox checkbox-xs" checked={useCloudflareAccess} onChange={(e) => setUseCloudflareAccess(e.target.checked)} />
          <span className="label-text text-xs">Behind Cloudflare Access</span>
        </label>
      )}
      <div className="sm:col-span-3 flex gap-2 justify-end">
        <button className="btn btn-xs btn-ghost" onClick={() => setOpen(false)}>Cancel</button>
        <button
          className="btn btn-xs btn-primary"
          disabled={!idValid || !modelId || (type === "openai-compatible" && !/^https:\/\/[^\s/]+\/\S*$/.test(baseUrl))}
          onClick={add}
        >
          Add to route
        </button>
      </div>
    </div>
  );
}

function KeysPanel(props: { routing: Routing; onDone: (text: string, ok: boolean) => Promise<void> }) {
  const { routing } = props;
  const { endpoints, routeOf } = useMemo(() => {
    const seen = new Map<string, Endpoint>();
    const routes = new Map<string, string>();
    for (const route of routing.routes) {
      for (const endpoint of route.endpoints) {
        if (endpoint.type === "openai-compatible" && !seen.has(endpoint.id)) {
          seen.set(endpoint.id, endpoint);
          routes.set(endpoint.id, route.route);
        }
      }
    }
    return { endpoints: [...seen.values()], routeOf: routes };
  }, [routing]);

  if (endpoints.length === 0) return null;

  return (
    <section className="card bg-base-100 border border-base-200 shadow-sm">
      <div className="card-body p-4 sm:p-5 gap-3">
        <h2 className="card-title text-lg font-medium">Keys</h2>
        <p className="text-sm text-base-content/70">
          Keys are stored encrypted and never shown again. Only the last four characters are displayed.
        </p>
        {endpoints.map((endpoint) => (
          <div key={endpoint.id} className="border-t border-base-200 pt-3">
            <div className="font-medium text-sm">
              {endpoint.name} <span className="text-base-content/50">({endpoint.id})</span>
            </div>
            {(["api-key", ...(endpoint.useCloudflareAccess ? ["cf-access-client-id", "cf-access-client-secret"] : [])] as SecretKind[]).map((kind) => (
              <SecretRow
                key={kind}
                endpointId={endpoint.id}
                kind={kind}
                status={routing.secrets[endpoint.id]?.[kind]}
                onDone={props.onDone}
              />
            ))}
            <TestButton
              route={routeOf.get(endpoint.id)!}
              endpointId={endpoint.id}
              enabled={routing.limits.testButtonEnabled}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

const TEST_ERROR_TEXT: Record<string, string> = {
  ok: "answered",
  http_error: "answered with an error status",
  invalid_json: "answered, but not with JSON",
  missing_key: "no key is set",
  key_url_mismatch: "the key was set for a different URL; set it again",
  settings_read_error: "the saved settings couldn't be read",
  settings_invalid: "the saved settings are invalid",
  key_read_error: "the key couldn't be read",
  not_on_route: "save the route first",
  not_applicable: "only OpenAI-compatible endpoints can be tested",
  invalid_url: "the URL isn't allowed",
  blocked_address: "the host resolves to a private or reserved address",
  dns_error: "the host couldn't be looked up",
  timeout: "no answer within the timeout",
  redirect: "it redirected (redirects are refused)",
  response_too_large: "the answer was too large",
  tls_error: "the HTTPS certificate check failed",
  connection_error: "the connection failed",
};

/** Sends one small request; shows only the status class and an error type. */
function TestButton(props: { route: string; endpointId: string; enabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ statusClass: string | null; errorType: string } | null>(null);
  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await client.mutations.adminTestModelEndpoint({ route: props.route, endpointId: props.endpointId });
      const parsed = response.data ? JSON.parse(response.data) : null;
      setResult(parsed && typeof parsed.errorType === "string" ? parsed : { statusClass: null, errorType: "connection_error" });
    } catch {
      setResult({ statusClass: null, errorType: "connection_error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-2 mt-2 text-xs">
      <button className="btn btn-xs" disabled={!props.enabled || busy} onClick={run}>
        {busy ? "Testing…" : "Test endpoint"}
      </button>
      {result && (
        <span className={result.errorType === "ok" ? "text-success" : "text-error"}>
          {result.statusClass ? `${result.statusClass}: ` : ""}
          {TEST_ERROR_TEXT[result.errorType] ?? result.errorType}
        </span>
      )}
    </div>
  );
}

function SecretRow(props: {
  endpointId: string;
  kind: SecretKind;
  status?: SecretStatus;
  onDone: (text: string, ok: boolean) => Promise<void>;
}) {
  const { endpointId, kind, status } = props;
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      const result = await client.mutations.adminSetEndpointSecret({ endpointId, kind, value });
      setValue("");
      if (!result.data) throw new Error(errorText(result, "Key not saved."));
      await props.onDone(`${SECRET_LABELS[kind]} saved for ${endpointId}.`, true);
    } catch (error) {
      setValue("");
      await props.onDone(error instanceof Error ? error.message : "Key not saved.", false);
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    if (!window.confirm(`Remove the ${SECRET_LABELS[kind]} for ${endpointId}?`)) return;
    setBusy(true);
    try {
      const result = await client.mutations.adminClearEndpointSecret({ endpointId, kind });
      if (!result.data) throw new Error(errorText(result, "Key not removed."));
      await props.onDone(`${SECRET_LABELS[kind]} removed for ${endpointId}.`, true);
    } catch (error) {
      await props.onDone(error instanceof Error ? error.message : "Key not removed.", false);
    } finally {
      setBusy(false);
    }
  };

  const statusText = status?.set
    ? `Set${status.last4 ? ` (ends in ${status.last4})` : ""}`
    : status?.legacySecret
      ? `Not set here: using the Amplify secret ${status.legacySecret}`
      : "Not set";

  return (
    <div className="flex flex-wrap items-center gap-2 mt-2 text-sm">
      <span className="w-56">{SECRET_LABELS[kind]}</span>
      <span className="w-72 text-base-content/70">{statusText}</span>
      <input
        type="password"
        autoComplete="off"
        className="input input-bordered input-xs w-56"
        placeholder="Paste a new value"
        value={value}
        aria-label={`New ${SECRET_LABELS[kind]}`}
        onChange={(e) => setValue(e.target.value)}
      />
      <button className="btn btn-xs btn-primary" disabled={busy || value.trim().length < 8} onClick={save}>Save</button>
      {status?.set && (
        <button className="btn btn-xs btn-ghost text-error" disabled={busy} onClick={clear}>Remove</button>
      )}
    </div>
  );
}

function ShowModelLabelSwitch(props: { setting: ShowModelLabelSetting; onDone: (text: string, ok: boolean) => Promise<void> }) {
  const { setting } = props;
  const [busy, setBusy] = useState(false);

  async function toggle(show: boolean) {
    setBusy(true);
    try {
      const result = await client.mutations.adminSetShowModelLabel({ show, expectedVersion: setting.version });
      const saved = parseJson<ShowModelLabelSetting>(result.data);
      if (!saved) throw new Error(errorText(result, "The switch was not saved."));
      await props.onDone(show ? "The model name now shows in chat." : "The model name is now hidden in chat.", true);
    } catch (error) {
      await props.onDone(error instanceof Error ? error.message : "The switch was not saved.", false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card bg-base-100 border border-base-200 shadow-sm">
      <div className="card-body p-4 sm:p-5 gap-2">
        <label className="flex items-center gap-3 cursor-pointer">
          <input
            type="checkbox"
            className="toggle toggle-primary"
            checked={setting.value}
            disabled={busy}
            onChange={(event) => void toggle(event.target.checked)}
          />
          <span className="font-medium">Show the model name in chat</span>
        </label>
        <p className="text-sm text-base-content/60">
          {setting.saved
            ? `${setting.value ? "On" : "Off"}, changed ${setting.updatedAt ? new Date(setting.updatedAt).toLocaleString() : ""}${setting.updatedByEmail ? ` by ${setting.updatedByEmail}` : ""}.`
            : "On (default), not changed yet."}{" "}
          The apps follow it from their next answer, within about a minute.
        </p>
      </div>
    </section>
  );
}

function AuditPanel(props: { items: AuditItem[] }) {
  return (
    <section className="card bg-base-100 border border-base-200 shadow-sm">
      <div className="card-body p-4 sm:p-5 gap-2">
        <h2 className="card-title text-lg font-medium">Recent changes</h2>
        {props.items.length === 0 && <p className="text-sm text-base-content/60">No changes yet.</p>}
        <ul className="text-sm space-y-1">
          {props.items.map((item) => (
            <li key={`${item.changedAt}-${item.action}-${item.route ?? item.endpointId}`}>
              <span className="text-base-content/60">{new Date(item.changedAt).toLocaleString()}</span>{" "}
              <span className="font-medium">{item.actorEmail || item.actorSub}</span>{" "}
              {item.action === "set_show_model_label" ? (
                <>
                  turned the model name in chat {item.newValue === "true" ? "on" : "off"} (was {item.oldValue === "true" ? "on" : "off"})
                </>
              ) : item.action === "save_route" ? (
                <>
                  changed <span className="font-medium">{item.route}</span>:{" "}
                  {item.oldOrder?.filter((e) => e.enabled).map((e) => e.id).join(" → ")} ⇒{" "}
                  {item.newOrder?.filter((e) => e.enabled).map((e) => e.id).join(" → ")}
                </>
              ) : (
                <>
                  {{ set_secret: "set", clear_secret: "removed", set_secret_failed: "failed to set", clear_secret_failed: "failed to remove" }[item.action] ?? item.action} the {SECRET_LABELS[item.secretKind as SecretKind] ?? "key"} for{" "}
                  <span className="font-medium">{item.endpointId}</span>
                </>
              )}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
