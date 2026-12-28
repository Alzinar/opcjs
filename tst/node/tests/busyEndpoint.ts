/**
 * WebSocket relay between the tests and a RefServer that can pretend that the server has problems. It
 * can answer the Hello message of a configurable number of connections with an Error message
 * (OPC 10000-6 §7.1.2.5), or not at all, and it can stop answering on connections that are already
 * open. All other connections are forwarded to the server, message by message.
 *
 * The RefServers answer every message, so on their own they cannot show how a client reacts to a
 * rejection or to a server that has stopped working. Unlike connectionProxy.ts, the relay has to
 * understand WebSockets. It accepts them without TLS, so the client needs `downgradeWssToWs()`.
 *
 * Used directly by the Node tests (via platform.ts) and, as Vitest browser commands, by tst/web (see
 * its vitest.config.ts), because a browser cannot listen on a port.
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { BinaryWriter, MsgError, StatusCode } from 'opcjs-base';
import { isBusyCommand } from './busyCommands.js';

class BusyEndpoint {
    private readonly connections = new Set<WebSocket>();
    private readonly listener = createServer();
    /** All TCP connections, including those on which no WebSocket was opened. */
    private readonly sockets = new Set<Socket>();
    private remainingRejections = 0;
    private remainingSilentConnections = 0;

    async listen(): Promise<void> {
        await once(this.listener, 'listening');
    }

    async execute(line: string): Promise<string> {
        if (!isBusyCommand(line)) throw new Error(`unknown command of the busy endpoint: ${line}`);
        const [name, argument] = line.split(' ');
        switch (name) {
            case 'RejectHello': {
                const previousCount = this.remainingRejections;
                this.remainingRejections = Number(argument);
                return String(previousCount);
            }
            case 'IgnoreHello':
                this.remainingSilentConnections = Number(argument);
                return '';
            case 'FreezeConnections':
                for (const connection of this.connections) connection.pause();
                return '';
            case 'ConnectionCount':
                return String(this.connections.size);
            case 'DropConnections':
                this.dropConnections();
                return '';
            default: {
                const stopped = new Promise((resolve) => this.listener.close(resolve));
                // A client that gives up while it connects may leave a socket without a WebSocket.
                for (const socket of this.sockets) socket.destroy();
                await stopped;
                return '';
            }
        }
    }

    private dropConnections(): void {
        for (const connection of this.connections) connection.terminate();
    }

    private accept(connection: WebSocket): void {
        this.connections.add(connection);
        connection.on('close', () => this.connections.delete(connection));
        // The error is followed by a close event, which handles it.
        connection.on('error', () => undefined);
        if (this.remainingSilentConnections > 0) {
            this.remainingSilentConnections--;
            connection.pause();
            return;
        }
        if (this.remainingRejections === 0) {
            this.forward(connection);
            return;
        }
        this.remainingRejections--;
        connection.once('message', () => {
            connection.send(encodeError(StatusCode.BadTcpServerTooBusy));
            connection.close();
        });
    }

    private forward(connection: WebSocket): void {
        // The RefServers have self-signed TLS certificates.
        const target = new WebSocket(this.targetUrl, 'opcua+uacp', { rejectUnauthorized: false });
        const opened = once(target, 'open').catch(() => undefined);

        connection.on('message', (data) => {
            void opened.then(() => {
                if (target.readyState === WebSocket.OPEN) target.send(data);
            });
        });
        connection.on('close', () => target.close());
        target.on('message', (data) => {
            if (!connection.isPaused && connection.readyState === WebSocket.OPEN) connection.send(data);
        });
        target.on('close', () => connection.close());
        target.on('error', () => connection.terminate());
    }

    constructor(port: number, private readonly targetUrl: string) {
        this.listener.on('connection', (socket) => {
            this.sockets.add(socket);
            socket.on('close', () => this.sockets.delete(socket));
        });
        new WebSocketServer({ server: this.listener }).on('connection', (connection) => this.accept(connection));
        this.listener.listen(port, '127.0.0.1');
    }
}

const endpoints = new Map<number, BusyEndpoint>();

/** Starts a relay on `port`, bound to localhost, that forwards connections to any path to `targetUrl`. */
export async function startBusyEndpoint(port: number, targetUrl: string): Promise<void> {
    const endpoint = new BusyEndpoint(port, targetUrl);
    await endpoint.listen();
    endpoints.set(port, endpoint);
}

/** Executes a command of the relay on `port` and returns its reply, which may be empty. */
export async function sendBusyCommand(port: number, line: string): Promise<string> {
    const endpoint = endpoints.get(port);
    if (!endpoint) throw new Error(`no busy endpoint on port ${port}`);
    if (line === 'Stop') endpoints.delete(port);
    return endpoint.execute(line);
}

function encodeError(statusCode: StatusCode): Uint8Array {
    const writer = new BinaryWriter();
    new MsgError(statusCode, 'The server is busy').encode(writer);
    writer.writeUInt32At(writer.getLength(), 4);
    return writer.getData();
}
