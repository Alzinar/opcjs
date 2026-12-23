/**
 * TCP proxy between the tests and a RefServer that can lose connections the way a network does. It
 * works below TLS and WebSocket, so neither side is told: the RefServers themselves can only close
 * a connection from their end.
 *
 * Used directly by the Node tests (via platform.ts) and, as Vitest browser commands, by tst/web (see
 * its vitest.config.ts), because a browser cannot listen on a port. Only depends on Node built-ins,
 * like serverControl.ts.
 */

import net from 'node:net';

/**
 * - `Reset`: ends all connections with a TCP reset (RST).
 * - `Close`: ends all connections normally (FIN), but without a WebSocket closing handshake.
 * - `GoDown`: like `Reset`, and refuses new connections until `GoUp`.
 * - `ResetNext <n>`: resets the next new connection when the client sends its n-th message on it, or
 *   none if n is 0.
 *   Counts pieces of data as they arrive, which are messages as long as each one is answered first.
 * - `ResetNextAnswer`: forwards the next message of a client, and resets the connection as soon as the
 *   server answers it. The server has executed the request then, but the client never knows.
 * - `PendingResets`: replies how many connections `ResetNext` still has to reset (0 or 1).
 * - `ConnectionCount`: replies the number of open connections.
 * - `Stop`: closes everything.
 */
export type ProxyCommand =
    'Reset' | 'Close' | 'GoDown' | 'GoUp' | `ResetNext ${number}` | 'ResetNextAnswer' | 'PendingResets' | 'ConnectionCount' | 'Stop';

class ConnectionProxy {
    private readonly connections = new Set<net.Socket>();
    private readonly listener = net.createServer((connection) => this.forward(connection));
    /** Message of the next connection that ends it; `undefined` if the connection is to last. */
    private fatalMessage: number | undefined;
    private swallowsNextAnswer = false;

    async listen(): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            this.listener.once('error', reject);
            this.listener.listen(this.port, '127.0.0.1', () => {
                this.listener.off('error', reject);
                resolve();
            });
        });
    }

    async execute(command: ProxyCommand): Promise<string> {
        const [name, argument] = command.split(' ');
        switch (name) {
            case 'Reset':
                this.resetAll();
                return '';
            case 'Close':
                for (const connection of this.connections) connection.end();
                return '';
            case 'GoDown':
            case 'Stop': {
                const stopped = new Promise((resolve) => this.listener.close(resolve));
                this.resetAll();
                await stopped;
                return '';
            }
            case 'GoUp':
                await this.listen();
                return '';
            case 'ResetNext':
                this.fatalMessage = Number(argument) || undefined;
                return '';
            case 'ResetNextAnswer':
                this.swallowsNextAnswer = true;
                return '';
            case 'PendingResets':
                return this.fatalMessage === undefined ? '0' : '1';
            case 'ConnectionCount':
                return String(this.connections.size);
            default:
                throw new Error(`unknown proxy command: ${command}`);
        }
    }

    private resetAll(): void {
        for (const connection of this.connections) connection.resetAndDestroy();
    }

    private forward(connection: net.Socket): void {
        const { fatalMessage } = this;
        let messageCount = 0;
        const target = net.connect(this.targetPort, 'localhost');
        this.connections.add(connection);

        connection.on('data', (data) => {
            messageCount++;
            if (messageCount === fatalMessage) {
                this.fatalMessage = undefined;
                connection.resetAndDestroy();
            } else {
                target.write(data);
            }
        });
        target.on('data', (data) => {
            if (this.swallowsNextAnswer) {
                this.swallowsNextAnswer = false;
                connection.resetAndDestroy();
            } else if (connection.writable) {
                connection.write(data);
            }
        });
        // The errors are followed by a close event, which handles them.
        connection.on('error', () => undefined);
        target.on('error', () => undefined);
        connection.on('close', () => {
            this.connections.delete(connection);
            target.destroy();
        });
        target.on('close', () => connection.destroy());
    }

    constructor(private readonly port: number, private readonly targetPort: number) {}
}

const proxies = new Map<number, ConnectionProxy>();

/** Starts a proxy on `port`, bound to localhost, that forwards all connections to `targetPort`. */
export async function startConnectionProxy(port: number, targetPort: number): Promise<void> {
    const proxy = new ConnectionProxy(port, targetPort);
    await proxy.listen();
    proxies.set(port, proxy);
}

/** Executes a command of the proxy on `port` and returns its reply, which may be empty. */
export async function sendProxyCommand(port: number, command: ProxyCommand): Promise<string> {
    const proxy = proxies.get(port);
    if (!proxy) throw new Error(`no proxy on port ${port}`);
    if (command === 'Stop') proxies.delete(port);
    return proxy.execute(command);
}
