// @effect-diagnostics nodeBuiltinImport:off - the test runs a real TLS h2 server to see which protocol fetch negotiates.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  configureOutboundFetchDispatcher,
  ignoreMacosTypeOfServiceEinval,
  installSystemCaCertificates,
  mergeLoopbackNoProxy,
  outboundHttpErrorDetail,
  resolveAutoEnvProxyConfig,
} from "./outboundHttp.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126; ALPN h2 requires TLS.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const server = NodeHttp2.createSecureServer(
  { allowHTTP1: true, key: TEST_KEY, cert: TEST_CERT },
  (request, response) => response.end(request.httpVersion),
);
let origin = "";
const defaultCaCertificates = NodeTls.getCACertificates("default");
const defaultDispatcher = Undici.getGlobalDispatcher();
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  Undici.setGlobalDispatcher(defaultDispatcher);
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(defaultAttemptTimeout);
});

afterAll(async () => {
  NodeTls.setDefaultCACertificates(defaultCaCertificates);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const versionViaGlobalDispatcher = async () => (await Undici.request(origin)).body.text();

const versionViaBuiltinFetch = () =>
  HttpClient.get(origin).pipe(
    Effect.flatMap((response) => response.text),
    Effect.provide(FetchHttpClient.layer),
  );

describe("configureOutboundFetchDispatcher HTTP/1.1 enforcement", () => {
  it("makes the global dispatcher negotiate HTTP/1.1 and keeps the env proxy agent", async () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    expect(await versionViaGlobalDispatcher()).toBe("2.0");

    configureOutboundFetchDispatcher({ env: {}, bundledUndiciVersion: "8.12.4" });
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
    configureOutboundFetchDispatcher({ env: {}, bundledUndiciVersion: "8.12.4" });
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  // Only bundled undici 8 (Node 26+) offers fetch h2 and can prove dispatcher replacement.
  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "moves the built-in fetch off HTTP/2",
    () =>
      Effect.gen(function* () {
        expect(yield* versionViaBuiltinFetch()).toBe("2.0");
        configureOutboundFetchDispatcher({ env: {} });
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
      }),
  );
});

const runNode = Effect.fnUntraced(function* (args: Array<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(process.execPath, args));
  return yield* Effect.all(
    {
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      exitCode: child.exitCode.pipe(Effect.map(Number)),
    },
    { concurrency: "unbounded" },
  );
}, Effect.scoped);

describe("ignoreMacosTypeOfServiceEinval", () => {
  const errnoError = (code: string) =>
    Object.assign(new Error(`setTypeOfService ${code}`), { code, syscall: "setTypeOfService" });

  it("swallows only an Error with code EINVAL on macOS", () => {
    let error: unknown = errnoError("EINVAL");
    const prototype = {
      setTypeOfService(this: NodeNet.Socket, _typeOfService: number): NodeNet.Socket {
        throw error;
      },
    };
    ignoreMacosTypeOfServiceEinval("darwin", prototype);

    const socket = new NodeNet.Socket();
    expect(prototype.setTypeOfService.call(socket, 0)).toBe(socket);

    error = errnoError("EPERM");
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow(error);

    error = { code: "EINVAL" };
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow();
  });

  // Bundled undici 7 calls this API from a socket callback. Keep the real fetch
  // in a child so an escaped EINVAL exits that process instead of breaking Vitest.
  it.effect.runIf(
    typeof (NodeNet.Socket.prototype as { setTypeOfService?: unknown }).setTypeOfService ===
      "function" && process.versions.undici?.startsWith("7.") === true,
  )("keeps built-in fetch working when setTypeOfService throws EINVAL", () =>
    Effect.gen(function* () {
      const child = yield* runNode([
        "--input-type=module",
        "--eval",
        `
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { ignoreMacosTypeOfServiceEinval } from ${JSON.stringify(new URL("./outboundHttp.ts", import.meta.url).href)};

NodeTls.setDefaultCACertificates([${JSON.stringify(TEST_CERT)}]);
let calls = 0;
NodeNet.Socket.prototype.setTypeOfService = () => {
  calls++;
  throw Object.assign(new Error("setTypeOfService EINVAL"), { code: "EINVAL" });
};
ignoreMacosTypeOfServiceEinval("darwin");
console.log(await (await fetch(${JSON.stringify(origin)})).text());
if (calls === 0) throw new Error("fetch did not call setTypeOfService");
`,
      ]);
      expect(child.exitCode, child.stderr).toBe(0);
      expect(child.stdout.trim()).toBe("1.1");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("configureOutboundFetchDispatcher", () => {
  it("normalizes loopback bypass and respects lowercase priority and opt-out", () => {
    expect(mergeLoopbackNoProxy(undefined)).toBe("127.0.0.1,localhost,::1");
    expect(mergeLoopbackNoProxy(".corp.local,localhost")).toBe(
      ".corp.local,localhost,127.0.0.1,::1",
    );
    expect(mergeLoopbackNoProxy("127.0.0.1:3773,[::1]")).toBe(
      "127.0.0.1:3773,[::1],127.0.0.1,localhost",
    );
    expect(mergeLoopbackNoProxy("*")).toBe("*");

    expect(
      resolveAutoEnvProxyConfig({
        HTTP_PROXY: "http://upper:8080",
        http_proxy: "http://lower:8080",
        HTTPS_PROXY: "http://https-upper:8443",
        NO_PROXY: ".internal",
      }),
    ).toEqual({
      httpProxy: "http://lower:8080",
      httpsProxy: "http://https-upper:8443",
      noProxy: ".internal,127.0.0.1,localhost,::1",
    });

    expect(
      resolveAutoEnvProxyConfig({
        HTTPS_PROXY: "http://proxy:8080",
        NODE_USE_ENV_PROXY: "0",
      }),
    ).toBeNull();
  });

  it.effect(
    "routes external requests through HTTP_PROXY while bypassing loopback without NODE_USE_ENV_PROXY",
    () =>
      Effect.gen(function* () {
        const proxyRequests: string[] = [];
        const listen = (handler: NodeHttp.RequestListener) =>
          Effect.acquireRelease(
            Effect.promise(async () => {
              const server = NodeHttp.createServer(handler);
              await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
              return { server, port: (server.address() as NodeNet.AddressInfo).port };
            }),
            ({ server }) =>
              Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
          );

        const proxy = yield* listen((request, response) => {
          proxyRequests.push(request.url ?? "");
          response.end(`proxied:${request.url}`);
        });
        const direct = yield* listen((_request, response) => {
          response.end("direct");
        });

        Undici.setGlobalDispatcher(new Undici.Agent());
        configureOutboundFetchDispatcher({
          env: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
          bundledUndiciVersion: "7.30.1",
        });
        expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);

        const getText = (url: string) =>
          HttpClient.get(url).pipe(
            Effect.flatMap((response) => response.text),
            Effect.provide(FetchHttpClient.layer),
          );

        expect(yield* getText("http://example.invalid/release")).toBe(
          "proxied:http://example.invalid/release",
        );
        expect(proxyRequests).toEqual(["http://example.invalid/release"]);

        expect(yield* getText(`http://127.0.0.1:${direct.port}/health`)).toBe("direct");
        expect(proxyRequests).toEqual(["http://example.invalid/release"]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "tunnels HTTPS requests through CONNECT, surfaces 407 proxy errors, and bypasses loopback",
    () =>
      Effect.gen(function* () {
        const connects: string[] = [];
        const proxy = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const proxyServer = NodeHttp.createServer();
            proxyServer.on("connect", (request, clientSocket, head) => {
              const target = request.url ?? "";
              connects.push(target);
              if (target.startsWith("auth-required.invalid:")) {
                clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
                clientSocket.destroy();
                return;
              }
              const [host, portText] = target.split(":");
              const upstream = NodeNet.connect(Number(portText), host, () => {
                clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
                if (head.length > 0) upstream.write(head);
                upstream.pipe(clientSocket);
                clientSocket.pipe(upstream);
              });
              upstream.on("error", () => clientSocket.destroy());
              clientSocket.on("error", () => upstream.destroy());
            });
            await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
            return {
              server: proxyServer,
              port: (proxyServer.address() as NodeNet.AddressInfo).port,
            };
          }),
          ({ server: proxyServer }) =>
            Effect.promise(
              () => new Promise<void>((resolve) => proxyServer.close(() => resolve())),
            ),
        );

        const proxyUrl = `http://127.0.0.1:${proxy.port}`;
        Undici.setGlobalDispatcher(new Undici.Agent());
        configureOutboundFetchDispatcher({
          env: { HTTPS_PROXY: proxyUrl },
          bundledUndiciVersion: "7.30.1",
        });

        // External HTTPS hits CONNECT and reports real undici 407 details.
        const rejected = yield* HttpClient.get("https://auth-required.invalid/release").pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.flip,
        );
        expect(outboundHttpErrorDetail(rejected)).toBe("proxy HTTP 407");
        expect(connects).toEqual(["auth-required.invalid:443"]);

        // Loopback HTTPS bypasses the auto-configured proxy and talks directly to the local TLS server.
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
        expect(connects).toEqual(["auth-required.invalid:443"]);

        // An established HTTPS CONNECT tunnel completes TLS and negotiates HTTP/1.1 through configureOutboundFetchDispatcher.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            vi.stubEnv("https_proxy", proxyUrl);
            vi.stubEnv("no_proxy", "");
          }),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );
        Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
        configureOutboundFetchDispatcher({ bundledUndiciVersion: "8.12.4" });
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
        expect(connects).toEqual(["auth-required.invalid:443", new URL(origin).host]);
      }).pipe(Effect.scoped),
  );

  it("does not enable proxy when NODE_USE_ENV_PROXY=0 and ignores malformed proxy URLs", () => {
    const plain = new Undici.Agent();
    Undici.setGlobalDispatcher(plain);
    configureOutboundFetchDispatcher({
      env: { HTTPS_PROXY: "http://proxy.example:8080", NODE_USE_ENV_PROXY: "0" },
      bundledUndiciVersion: "7.30.1",
    });
    expect(Undici.getGlobalDispatcher()).toBe(plain);

    for (const invalidProxy of ["not-a-valid-proxy-url", "proxy.corp:8080"]) {
      Undici.setGlobalDispatcher(plain);
      configureOutboundFetchDispatcher({
        env: { HTTPS_PROXY: invalidProxy },
        bundledUndiciVersion: "8.12.4",
      });
      expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.Agent);
      expect(Undici.getGlobalDispatcher()).not.toBeInstanceOf(Undici.EnvHttpProxyAgent);
    }
  });
});

describe("installSystemCaCertificates", () => {
  it("appends only missing system roots while preserving existing default roots", () => {
    let installed: ReadonlyArray<string> | undefined;
    const tls = {
      getCACertificates: (type: "default" | "system") =>
        type === "default" ? ["bundled-1", "extra-1"] : ["bundled-1", "corp-root"],
      setDefaultCACertificates: (certs: ReadonlyArray<string>) => {
        installed = certs;
      },
    };
    expect(installSystemCaCertificates({ execArgv: [], nodeOptions: "", tls })).toBe(true);
    expect(installed).toEqual(["bundled-1", "extra-1", "corp-root"]);
  });

  it("skips when CA flags are explicit, default trust is non-enumerable, or nothing is missing", () => {
    let calls = 0;
    const makeTls = (defaults: ReadonlyArray<string>, system: ReadonlyArray<string>) => ({
      getCACertificates: (type: "default" | "system") => (type === "default" ? defaults : system),
      setDefaultCACertificates: () => {
        calls++;
      },
    });
    expect(
      installSystemCaCertificates({
        execArgv: ["--use-system-ca"],
        nodeOptions: "",
        tls: makeTls(["a"], ["b"]),
      }),
    ).toBe(false);
    expect(
      installSystemCaCertificates({
        execArgv: ["--use-bundled-ca"],
        nodeOptions: "",
        tls: makeTls(["a"], ["b"]),
      }),
    ).toBe(false);
    expect(
      installSystemCaCertificates({
        execArgv: [],
        nodeOptions: "--tls-max-v1.2 --use-openssl-ca",
        tls: makeTls(["a"], ["b"]),
      }),
    ).toBe(false);
    expect(
      installSystemCaCertificates({
        execArgv: [],
        nodeOptions: "--use-bundled-ca",
        tls: makeTls(["a"], ["b"]),
      }),
    ).toBe(false);
    expect(
      installSystemCaCertificates({
        execArgv: [],
        nodeOptions: "",
        tls: makeTls([], ["b"]),
      }),
    ).toBe(false);
    expect(
      installSystemCaCertificates({
        execArgv: [],
        nodeOptions: "",
        tls: makeTls(["a"], ["a"]),
      }),
    ).toBe(false);
    expect(calls).toBe(0);
  });
});

describe("outboundHttpErrorDetail", () => {
  it("extracts HTTP status, proxy tunnel status, and deepest TLS/socket codes without leaking URLs", () => {
    const request = HttpClientRequest.get("https://updates.example.com/latest.yml?token=secret");
    const statusError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({
        request,
        response: HttpClientResponse.fromWeb(request, new Response("", { status: 407 })),
      }),
    });
    expect(outboundHttpErrorDetail(statusError)).toBe("HTTP 407");

    const tlsCause = Object.assign(new Error("unable to verify"), {
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    });
    const tlsError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause: new TypeError("fetch failed", {
          cause: Object.assign(new Error("proxy connect failed", { cause: tlsCause }), {
            code: "UND_ERR_CONNECT_TIMEOUT",
          }),
        }),
      }),
    });
    expect(outboundHttpErrorDetail(tlsError)).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE");

    const aggregateError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause: new TypeError("fetch failed", {
          cause: new AggregateError([
            Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
          ]),
        }),
      }),
    });
    expect(outboundHttpErrorDetail(aggregateError)).toBe("ECONNREFUSED");

    const tunnel407 = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause: new TypeError("fetch failed", {
          cause: Object.assign(new Error("Proxy response (407) !== 200 when HTTP Tunneling"), {
            code: "UND_ERR_ABORTED",
          }),
        }),
      }),
    });
    expect(outboundHttpErrorDetail(tunnel407)).toBe("proxy HTTP 407");

    const secretMessageError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause: new Error("failed https://updates.example.com/latest.yml?token=secret"),
      }),
    });
    expect(outboundHttpErrorDetail(secretMessageError)).toBeUndefined();
  });
});
