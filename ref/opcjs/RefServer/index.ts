/**
 * RefServer — reference OPC UA server built with `opcjs-server`, used to
 * exercise `opcjs-client` (via tst/node and tst/web) against a server built
 * from the opcjs stack itself, mirroring ref/uaNet1/RefServer.
 *
 * Exposes the address space shared by all RefServers (see addressSpace.ts and
 * "Common address space" in ref/README.md), in a dedicated custom namespace
 * (`http://opcjs.dev/UA/RefServer/`, landing at ns=2).
 *
 * Listens on `opc.tcp://localhost:62560/RefServer` and `opc.wss://localhost:62547/RefServer`, with
 * its RSA application certificate for TLS.
 *
 * Offers every SecurityPolicy of opcjs, so it has a certificate for each kind of key.
 *
 * A second, "strict" server listens on port 62550 for WebSockets without TLS, and on 62561 for TCP. It has its own trust list and refuses every
 * client that was not added to it with the control command `TrustClient`.
 *
 * Users log in anonymously, or with a name that was created with the control command `CreateUser`. The
 * user `operator` has the role Operator, and `admin` the role SecurityAdmin.
 *
 * Also exposes a minimal, localhost-only HTTP control endpoint (see
 * `startControlServer`) that RefClient's ref-test suite uses to simulate a
 * server shutdown, drop connections, close sessions, add a namespace, etc. against
 * this shared instance — not part of the OPC UA protocol itself.
 */

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AddressSpace, AuthenticationError, ConfigurationServer, OpcUaServer, type SessionManager, type TlsOptions } from 'opcjs-server';
import { CERTIFICATE_KEY_TYPES, createDefaultCertificateStore, type ICertificateStore, ServerStateEnum, StatusCode, Variant, WellKnownRoles, uaDouble, uaInt32 } from 'opcjs-base';
import { buildAddressSpace, type RefAddressSpace } from './addressSpace.js';

const port = 62547;
const tcpPort = 62560;
const endpointPath = '/RefServer';
const applicationUri = 'urn:opcjs:RefServer';
/** Port for the test-only control HTTP endpoint (see `startControlServer`). */
const controlPort = 62548;
/** Port of the server that only accepts trusted clients. */
const strictPort = 62550;
const strictTcpPort = 62561;
/** Lowered from the 10 s default so tests can exercise session expiry quickly. */
const minSessionTimeoutMs = 1000;
/** Raised from the default of 5, because all tests together fail to log in more often than that. */
const maxFailedLogins = 1_000_000;

type RefServer = {
  server: OpcUaServer;
  configuration: ConfigurationServer;
  /** Replaced when the server restarts, like the functions that count for it. */
  addressSpace: AddressSpace;
  integerVariable: RefAddressSpace['integerVariable'];
  triangleVariable: RefAddressSpace['triangleVariable'];
  /** How often a client has written an attribute. */
  getWriteCount: () => number;
  /** How often a client has called the method `Add`. */
  getCallCount: () => number;
  /** Passwords by user name. Kept in clear text for tests only; store a hash in production. */
  users: Map<string, string>;
  /** Whether every login is refused. */
  areLoginsRefused: boolean;
};
type StrictServer = { server: OpcUaServer; certificateStore: ICertificateStore };

/**
 * Executes one line of the control protocol shared by all RefServers
 * (see "Control channel" in ref/README.md) and returns the reply payload (may be empty).
 */
async function executeCommand(
  refServer: RefServer,
  strictServer: StrictServer,
  line: string,
): Promise<string> {
  const { server, configuration, addressSpace, getWriteCount, getCallCount } = refServer;
  const [command, ...args] = line.trim().split(' ');
  switch (command) {
    case 'Shutdown': {
      const estimatedReturnTime = Number(args[0]);
      addressSpace.setServerState(
        ServerStateEnum.Shutdown,
        estimatedReturnTime > 0 ? new Date(estimatedReturnTime) : undefined,
        { time: new Date(Date.now() + 60_000), reason: 'Simulated by a test' },
      );
      return '';
    }
    case 'Running':
      addressSpace.setServerState(ServerStateEnum.Running);
      return '';
    case 'DropConnections':
      server.dropAllConnections();
      return '';
    case 'CloseSessions':
      server.closeAllSessions();
      return '';
    case 'ExpireSessions':
      server.closeAllSessions({ deleteSubscriptions: false });
      return '';
    case 'SessionCount':
      return String(server.sessionCount);
    case 'WriteCount':
      return String(getWriteCount());
    case 'CallCount':
      return String(getCallCount());
    case 'RefuseLogins':
      if (args[0] !== 'on' && args[0] !== 'off') throw new Error('RefuseLogins needs on or off');
      refServer.areLoginsRefused = args[0] === 'on';
      return '';
    case 'CreateUser': {
      const [name, length] = [args[0], Number(args[1])];
      if (!name || !Number.isInteger(length) || length < 1) throw new Error('CreateUser needs a name and a positive length');
      const password = randomBytes(length).toString('hex').slice(0, length);
      refServer.users.set(name, password);
      return password;
    }
    case 'SetLoginLockout': {
      const [failures, durationMs] = args.map(Number);
      if (!Number.isInteger(failures) || failures < 1 || !(durationMs >= 0)) {
        throw new Error('SetLoginLockout needs a positive number of failures and a duration');
      }
      configuration.maxFailedLogins = failures;
      configuration.loginLockoutMs = durationMs;
      return '';
    }
    case 'Restart': {
      const downtimeMs = Number(args[0]);
      if (!(downtimeMs >= 0) || args.length > 2) throw new Error('Restart needs a duration, and optionally one URI');
      await restart(refServer, downtimeMs, args[1]);
      return '';
    }
    case 'AddNamespace': {
      if (args.length !== 1) throw new Error('AddNamespace needs exactly one URI');
      return String(addressSpace.addNamespace(args[0]));
    }
    case 'SetMaxSessions': {
      const maxSessions = Number(args[0]);
      if (!Number.isInteger(maxSessions) || maxSessions < 1) throw new Error('SetMaxSessions needs a positive integer');
      configuration.maxSessions = maxSessions;
      return '';
    }
    case 'SetMaxSessionTimeout': {
      const maxSessionTimeoutMs = Number(args[0]);
      if (!(maxSessionTimeoutMs >= minSessionTimeoutMs)) throw new Error(`SetMaxSessionTimeout needs a number >= ${minSessionTimeoutMs}`);
      configuration.maxSessionTimeoutMs = maxSessionTimeoutMs;
      return '';
    }
    case 'TrustClient': {
      if (args.length !== 1) throw new Error('TrustClient needs exactly one base64 encoded certificate');
      await strictServer.certificateStore.addTrusted(Uint8Array.from(Buffer.from(args[0], 'base64')));
      return '';
    }
    default:
      throw new Error(`unknown command: ${line}`);
  }
}

/**
 * Starts a minimal HTTP server, bound to localhost only, that lets RefClient's ref-test
 * suite drive the running `OpcUaServer` instance:
 * - `POST /control` with a plain-text body holding one control-protocol line.
 * - `POST /server-state` with a JSON body `{ state: 'Shutdown' | 'Running', estimatedReturnTime?: number }`
 *   (epoch ms), equivalent to the `Shutdown <epochMs>` / `Running` lines.
 * Replies `200` with the command's payload, or `400` with the error message.
 */
function startControlServer(refServer: RefServer, strictServer: StrictServer): HttpServer {
  const httpServer = createHttpServer((req, res) => {
    if (req.method !== 'POST' || (req.url !== '/control' && req.url !== '/server-state')) {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk; });
    req.on('end', async () => {
      try {
        let line = body;
        if (req.url === '/server-state') {
          const { state, estimatedReturnTime } = JSON.parse(body) as {
            state: 'Running' | 'Shutdown';
            estimatedReturnTime?: number;
          };
          line = state === 'Shutdown' ? `Shutdown ${estimatedReturnTime ?? 0}` : 'Running';
        }
        const reply = await executeCommand(refServer, strictServer, line);
        res.writeHead(200).end(reply);
      } catch (error) {
        res.writeHead(400).end(error instanceof Error ? error.message : String(error));
      }
    });
  });
  httpServer.listen(controlPort, '127.0.0.1');
  return httpServer;
}

/** Folder of a certificate store below the shared, gitignored tmp/ folder. */
function getPkiBaseDir(directory: string): string {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  return path.join(repoRoot, 'tmp', 'ref', 'opcjs', 'RefServer', directory);
}

/** Reads the RSA certificate of a store, which has to exist, and its private key. */
async function readTlsOptions(directory: string): Promise<TlsOptions> {
  const ownDir = path.join(getPkiBaseDir(directory), 'own');
  const readPem = async (label: string, ...file: string[]): Promise<string> => {
    const lines = (await readFile(path.join(ownDir, ...file))).toString('base64').match(/.{1,64}/g) ?? [];
    return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
  };
  return {
    cert: await readPem('CERTIFICATE', 'certs', 'own.der'),
    key: await readPem('PRIVATE KEY', 'private', 'own.key'),
  };
}

/** Opens a certificate store under the shared, gitignored tmp/ folder; creates the server certificates on first use. */
async function openCertificateStore(
  directory: string,
  unknownCertificatePolicy: 'reject' | 'trust',
): Promise<ICertificateStore> {
  const certificateStore = await createDefaultCertificateStore({
    pkiBaseDir: getPkiBaseDir(directory),
    unknownCertificatePolicy,
  });
  for (const keyType of CERTIFICATE_KEY_TYPES) {
    if (!(await certificateStore.getOwn(keyType))) {
      await certificateStore.generateOwn({ applicationUri, commonName: 'RefServer', dnsNames: ['localhost'] }, keyType);
    }
  }
  return certificateStore;
}

export async function createServer(): Promise<RefServer> {
  const users = new Map<string, string>();
  const certificateStore = await openCertificateStore('pki', 'trust');
  const configuration = ConfigurationServer.fromOptions({
    productName: 'RefServer',
    company: 'opcjs',
    softwareVersion: '1.2.3',
    buildNumber: '45',
    buildDate: new Date('2026-01-01T00:00:00Z'),
    applicationUri,
    // Test convenience only; never trust unknown certificates in production.
    certificateStore,
    port,
    tls: await readTlsOptions('pki'),
    tcpPort,
    endpointPath,
    authenticateUser: ({ userName, password }) => users.get(userName) === password,
    assignRoles: ({ userName }) => {
      if (userName === 'operator') return [WellKnownRoles.Operator];
      return userName === 'admin' ? [WellKnownRoles.SecurityAdmin] : [];
    },
    maxFailedLogins,
    enableDiagnostics: true,
  });
  configuration.minSessionTimeoutMs = minSessionTimeoutMs;

  const server = new OpcUaServer(configuration);
  const refServer: RefServer = { server, configuration, ...createAddressSpace(), users, areLoginsRefused: false };
  server.addressSpace = refServer.addressSpace;

  // Change the Integer and Triangle variables periodically so subscribing clients observe
  // changing values, without requiring a client-initiated Write.
  let counter = 0;
  let triangle = 0;
  let triangleStep = 1;
  const changeTimer = setInterval(() => {
    counter += 1;
    refServer.integerVariable.setValue(Variant.newFrom(uaInt32(counter)));

    triangle += triangleStep;
    if (triangle >= 100 || triangle <= 0) triangleStep = -triangleStep;
    refServer.triangleVariable.setValue(Variant.newFrom(uaDouble(triangle)));
  }, 200);
  changeTimer.unref();

  return refServer;
}

/** Builds the address space, see {@link buildAddressSpace}, and counts what clients do with it. */
function createAddressSpace(precedingNamespaceUri?: string): RefAddressSpace & Pick<RefServer, 'getWriteCount'> {
  const refAddressSpace = buildAddressSpace(precedingNamespaceUri);
  return { ...refAddressSpace, getWriteCount: countWrites(refAddressSpace.addressSpace) };
}

/**
 * Stops the server and starts it again after `downtimeMs` with a new address space. For clients, it is the
 * same as another process: the connections, sessions, subscriptions and written values are gone.
 */
async function restart(refServer: RefServer, downtimeMs: number, precedingNamespaceUri?: string): Promise<void> {
  const { server } = refServer;
  await server.stop();
  await new Promise(resolve => setTimeout(resolve, downtimeMs));
  Object.assign(refServer, createAddressSpace(precedingNamespaceUri));
  server.addressSpace = refServer.addressSpace;
  await server.start();
  refuseLoginsOnDemand(refServer);
}

/** Counts the calls of `write()`, which the server makes once per written attribute. */
function countWrites(addressSpace: AddressSpace): () => number {
  const write = addressSpace.write.bind(addressSpace);
  let count = 0;
  addressSpace.write = (...args) => {
    count++;
    return write(...args);
  };
  return () => count;
}

/**
 * Makes a running server reject every ActivateSession request while `areLoginsRefused` is set,
 * including those of anonymous users, which `opcjs-server` has no hook for.
 */
function refuseLoginsOnDemand(refServer: RefServer): void {
  const { sessionManager } = refServer.server as unknown as { sessionManager: SessionManager };
  const activateSession = sessionManager.activateSession.bind(sessionManager);
  sessionManager.activateSession = async (...args) => {
    if (refServer.areLoginsRefused) {
      throw new AuthenticationError('Logins are refused', StatusCode.BadIdentityTokenRejected);
    }
    return activateSession(...args);
  };
}

/** Creates the server that only accepts trusted clients. It has nothing but the standard nodes. */
async function createStrictServer(): Promise<StrictServer> {
  const certificateStore = await openCertificateStore('strict-pki', 'reject');
  const server = new OpcUaServer(ConfigurationServer.fromOptions({
    productName: 'StrictRefServer',
    company: 'opcjs',
    applicationUri,
    certificateStore,
    allowSecurityPolicyNone: false,
    port: strictPort,
    tcpPort: strictTcpPort,
    endpointPath,
  }));
  return { server, certificateStore };
}

async function main(): Promise<void> {
  const refServer = await createServer();
  const { server } = refServer;
  const strictServer = await createStrictServer();
  await server.start();
  refuseLoginsOnDemand(refServer);
  await strictServer.server.start();
  const controlServer = startControlServer(refServer, strictServer);

  console.log('Server started.');
  for (const endpointUrl of [server, strictServer.server].flatMap(({ endpointUrls }) => endpointUrls)) {
    console.log(`  ${endpointUrl}`);
  }
  console.log('Press Ctrl+C to exit...');

  await new Promise<void>(resolve => {
    process.on('SIGINT', () => resolve());
    process.on('SIGTERM', () => resolve());
  });

  await new Promise<void>(resolve => controlServer.close(() => resolve()));
  await strictServer.server.stop();
  await server.stop();
}

// Only run as a script when executed directly (e.g. `node index.js`), not when imported by tests.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
