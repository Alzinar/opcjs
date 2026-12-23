/**
 * An endpoint of the RefServer that can pretend to be too busy: it answers the Hello message of a
 * configurable number of connections with an Error message (OPC 10000-6 §7.1.2.5). All other
 * connections are forwarded to the RefServer, message by message.
 *
 * `opcjs-server` accepts every Hello message, so its own endpoints cannot be used to test how a
 * client reacts to a rejection.
 */

import { BinaryWriter, MsgError, StatusCode } from 'opcjs-base';
import { NodeWebSocketAdapter, WebSocketListener } from 'opcjs-server';

type Connection = ConstructorParameters<typeof NodeWebSocketAdapter>[0];

export class BusyEndpoint {
  /** Number of connections that will still be rejected. */
  remainingRejections = 0;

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

  private accept(connection: Connection): void {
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
    target.onmessage = ({ data }) => connection.send(new Uint8Array(data as ArrayBuffer));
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
