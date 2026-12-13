import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);
export const loadUndici = () => requireUndici("undici") as typeof Undici;

const DEFAULT_LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const PROXY_TUNNEL_STATUS_PATTERN = /Proxy response \((\d{3})\) !== 200 when HTTP Tunneling/i;
const PROXY_AUTH_REQUIRED_PATTERN = /Proxy Authentication Required \(407\)/i;
const EXPLICIT_CA_FLAG_PATTERN = /(?:^|\s)--use-(?:system|openssl|bundled)-ca(?:\s|$)/;

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

const readNonEmptyEnv = (
  env: Readonly<Record<string, string | undefined>>,
  lower: string,
  upper: string,
): string | undefined => {
  const value = (env[lower] ?? env[upper])?.trim();
  return value && value.length > 0 ? value : undefined;
};

/** Ensures local server/metrics loopback traffic bypasses an auto-enabled proxy. */
export function mergeLoopbackNoProxy(noProxy: string | undefined): string {
  const entries = (noProxy ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.includes("*")) return entries.join(",");

  const covered = new Set(entries.map((entry) => entry.replace(/^\[(.+)\]$/, "$1").toLowerCase()));
  for (const host of DEFAULT_LOOPBACK_NO_PROXY) {
    if (!covered.has(host)) entries.push(host);
  }
  return entries.join(",");
}

export interface AutoEnvProxyConfig {
  readonly httpProxy: string;
  readonly httpsProxy: string;
  readonly noProxy: string;
}

/**
 * Reads standard proxy env vars when NODE_USE_ENV_PROXY is not explicitly disabled (`0`).
 * Lowercase variables win over uppercase, matching undici and curl.
 */
export function resolveAutoEnvProxyConfig(
  env: Readonly<Record<string, string | undefined>>,
): AutoEnvProxyConfig | null {
  if (env.NODE_USE_ENV_PROXY?.trim() === "0") return null;
  const httpProxy = readNonEmptyEnv(env, "http_proxy", "HTTP_PROXY");
  const httpsProxy = readNonEmptyEnv(env, "https_proxy", "HTTPS_PROXY");
  if (httpProxy === undefined && httpsProxy === undefined) return null;
  return {
    httpProxy: httpProxy ?? "",
    httpsProxy: httpsProxy ?? "",
    noProxy: mergeLoopbackNoProxy(readNonEmptyEnv(env, "no_proxy", "NO_PROXY")),
  };
}

/**
 * A dispatcher on HTTP/1.1 that uses the proxy settings of --use-env-proxy / NODE_USE_ENV_PROXY
 * (or auto-enabled proxy env vars) when fetch does. `connect` reaches only connections made from
 * here, never a proxy's side.
 */
export function makeHttp1Dispatcher(
  undici: typeof Undici,
  options: Pick<Undici.Agent.Options, "connect"> = {},
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  proxy: Undici.EnvHttpProxyAgent.Options | undefined = undici.getGlobalDispatcher().constructor
    .name === "EnvHttpProxyAgent"
    ? (resolveAutoEnvProxyConfig(process.env) ?? {})
    : undefined,
): Undici.Dispatcher {
  return proxy === undefined
    ? new undici.Agent({ ...options, allowH2: false })
    : new undici.EnvHttpProxyAgent({
        ...proxy,
        ...options,
        allowH2: false,
        // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
        clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
      });
}

const makeHttp1EnvProxyAgent = (undici: typeof Undici, config?: AutoEnvProxyConfig) =>
  makeHttp1Dispatcher(undici, {}, config ?? {});

/**
 * Applies standard proxy env vars to built-in fetch without requiring NODE_USE_ENV_PROXY=1,
 * and avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936).
 */
export function configureOutboundFetchDispatcher(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly bundledUndiciVersion?: string | undefined;
}): void {
  const env = options?.env ?? process.env;
  const bundledUndiciVersion =
    options !== undefined && "bundledUndiciVersion" in options
      ? options.bundledUndiciVersion
      : process.versions.undici;
  const forceHttp1 = builtinFetchUsesHttp2(bundledUndiciVersion);
  const undici = requireUndici("undici") as typeof Undici;
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  const alreadyUsesEnvProxy = undici.getGlobalDispatcher().constructor.name === "EnvHttpProxyAgent";
  if (alreadyUsesEnvProxy) {
    if (forceHttp1) undici.setGlobalDispatcher(makeHttp1EnvProxyAgent(undici));
    return;
  }

  const autoProxy = resolveAutoEnvProxyConfig(env);
  if (autoProxy !== null) {
    try {
      undici.setGlobalDispatcher(makeHttp1EnvProxyAgent(undici, autoProxy));
      return;
    } catch {
      // Malformed proxy env vars must not prevent the CLI or desktop backend from starting.
    }
  }

  if (forceHttp1) {
    undici.setGlobalDispatcher(new undici.Agent({ allowH2: false }));
  }
}

/**
 * Merges OS root certificates into Node's default trust store so corporate proxy CAs work
 * alongside bundled roots and NODE_EXTRA_CA_CERTS without disabling TLS verification.
 */
export function installSystemCaCertificates(options?: {
  readonly execArgv?: ReadonlyArray<string>;
  readonly nodeOptions?: string | undefined;
  readonly tls?: {
    readonly getCACertificates: (type: "default" | "system") => ReadonlyArray<string>;
    readonly setDefaultCACertificates: (certs: ReadonlyArray<string>) => void;
  };
}): boolean {
  const execArgv = options?.execArgv ?? process.execArgv;
  const nodeOptions =
    options !== undefined && "nodeOptions" in options
      ? options.nodeOptions
      : process.env.NODE_OPTIONS;
  if (
    execArgv.includes("--use-system-ca") ||
    execArgv.includes("--use-openssl-ca") ||
    execArgv.includes("--use-bundled-ca") ||
    (nodeOptions !== undefined && EXPLICIT_CA_FLAG_PATTERN.test(nodeOptions))
  ) {
    return false;
  }
  const tls = options?.tls ?? NodeTls;
  if (
    typeof tls.getCACertificates !== "function" ||
    typeof tls.setDefaultCACertificates !== "function"
  ) {
    return false;
  }
  try {
    const current = tls.getCACertificates("default");
    // --use-openssl-ca roots are not enumerable; replacing an empty list would discard them.
    if (current.length === 0) return false;
    const system = tls.getCACertificates("system");
    if (system.length === 0) return false;
    const existing = new Set(current);
    const additions = system.filter((certificate) => !existing.has(certificate));
    if (additions.length === 0) return false;
    tls.setDefaultCACertificates([...current, ...additions]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts a safe, URL-free reason (HTTP status, proxy tunnel status, TLS/socket error code)
 * from a failed outbound HTTP request so diagnostics never leak query tokens.
 */
export function outboundHttpErrorDetail(error: unknown): string | undefined {
  let proxyDetail: string | undefined;
  let deepestCode: string | undefined;
  const seen = new Set<object>();

  const visit = (current: unknown, depth: number): string | undefined => {
    if (depth > 10 || typeof current !== "object" || current === null || seen.has(current)) {
      return undefined;
    }
    seen.add(current);
    const record = current as Record<string, unknown>;

    if (record._tag === "StatusCodeError") {
      const response = record.response;
      if (
        typeof response === "object" &&
        response !== null &&
        typeof (response as Record<string, unknown>).status === "number"
      ) {
        return `HTTP ${(response as Record<string, unknown>).status}`;
      }
    }

    if (typeof record.message === "string") {
      if (PROXY_AUTH_REQUIRED_PATTERN.test(record.message)) {
        proxyDetail = "proxy HTTP 407";
      } else {
        const tunnelMatch = PROXY_TUNNEL_STATUS_PATTERN.exec(record.message);
        if (tunnelMatch?.[1] !== undefined) {
          proxyDetail = `proxy HTTP ${tunnelMatch[1]}`;
        }
      }
    }

    if (typeof record.code === "string" && ERROR_CODE_PATTERN.test(record.code)) {
      deepestCode = record.code;
    }

    for (const next of [record.reason, record.cause]) {
      const status = visit(next, depth + 1);
      if (status !== undefined) return status;
    }
    if (Array.isArray(record.errors)) {
      for (const entry of record.errors) {
        const status = visit(entry, depth + 1);
        if (status !== undefined) return status;
      }
    }
    return undefined;
  };

  return visit(error, 0) ?? proxyDetail ?? deepestCode;
}

// @types/node does not declare setTypeOfService yet.
type TypeOfServiceSocket = {
  setTypeOfService?: (this: NodeNet.Socket, typeOfService: number) => NodeNet.Socket;
};

// Bundled undici calls this from a socket callback without catching. On macOS,
// EINVAL after a peer reset must not exit the server over an optional QoS hint.
export function ignoreMacosTypeOfServiceEinval(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform = process.platform,
  socketPrototype: TypeOfServiceSocket = NodeNet.Socket.prototype as TypeOfServiceSocket,
): void {
  if (platform !== "darwin") return;
  const setTypeOfService = socketPrototype.setTypeOfService;
  if (typeof setTypeOfService !== "function") return;
  socketPrototype.setTypeOfService = function (...args) {
    try {
      return setTypeOfService.apply(this, args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EINVAL") return this;
      throw error;
    }
  };
}

/**
 * Node's 250 ms Happy Eyeballs attempt timeout abandons a working-but-slow IPv4
 * connect when IPv6 is advertised but unroutable, which broke the ACP registry
 * fetch. A larger `--network-family-autoselection-attempt-timeout` still wins.
 */
export function extendConnectionAttemptTimeout(): void {
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(NodeNet.getDefaultAutoSelectFamilyAttemptTimeout(), 1_000),
  );
}
