/**
 * An endpoint of the RefServer that can pretend to have problems. It can answer the Hello message of
 * a configurable number of connections with an Error message (OPC 10000-6 §7.1.2.5), or not at all,
 * and it can stop answering on connections that are already open. All other connections are forwarded
 * to the RefServer, message by message.
 *
 * `opcjs-server` answers every message, so its own endpoints cannot be used to test how a client
 * reacts to a rejection or to a server that has stopped working.
 */

import { BinaryWriter, MsgError, StatusCode } from 'opcjs-base';
import { NodeWebSocketAdapter, WebSocketListener } from 'opcjs-server';

type Connection = ConstructorParameters<typeof NodeWebSocketAdapter>[0];

export class BusyEndpoint {
  /** Number of connections that will still be rejected. */
  remainingRejections = 0;
  /** Number of connections that will still get no answer at all. */
  remainingSilentConnections = 0;

  private readonly connections = new Set<Connection>();
  private readonly listener: WebSocketListener;

  start(): Promise<void> {
    return this.listener.start();
  }

  stop(): Promise<void> {
    this.listener.dropAllConnections();
    return this.listener.stop();
  }

  dropConnections(): void {
    this.listener.dropAllConnections();
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  /**
   * Stops answering on all open connections, although they stay open. Nothing is read from them any
   * more either, so not even the closing of a WebSocket is answered or noticed.
   */
  freezeConnections(): void {
    for (const connection of this.connections) connection.pause();
  }

  private accept(connection: Connection): void {
    this.connections.add(connection);
    connection.on('close', () => this.connections.delete(connection));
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

  private forward(connection: Connection): void {
    const target = new WebSocket(this.targetUrl, 'opcua+uacp');
    target.binaryType = 'arraybuffer';
    const opened = new Promise<void>((resolve) => { target.onopen = () => resolve(); });

    connection.on('message', (data: Buffer) => { void opened.then(() => target.send(new Uint8Array(data))); });
    connection.on('close', () => target.close());
    target.onmessage = ({ data }) => {
      if (!connection.isPaused) connection.send(new Uint8Array(data as ArrayBuffer));
    };
    target.onclose = () => connection.close();
    target.onerror = () => connection.terminate();
  }

  constructor(port: number, path: string, private readonly targetUrl: string) {
    this.listener = new WebSocketListener(port, path, (connection) => this.accept(connection));
  }
}

function encodeError(statusCode: StatusCode): Uint8Array {
  const writer = new BinaryWriter();
  new MsgError(statusCode, 'The server is busy').encode(writer);
  writer.writeUInt32At(writer.getLength(), 4);
  return writer.getData();
}
