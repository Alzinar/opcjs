import { BinaryWriter } from "../../codecs/binary/binaryWriter";
import { SecureChannelContext } from "../../secureChannel/secureChannelContext";
import { SecureChannelError } from "../../secureChannel/secureChannelError";
import { StatusCodeToString } from "../../types/statusCode";
import { getLogger } from "../../utils/logger/loggerProvider";
import { MsgAck } from "../messages/msgAck";
import { MsgBase } from "../messages/msgBase";
import { MsgError } from "../messages/msgError";
import { MsgHello } from "../messages/msgHello";
import {
  MsgTypeAck,
  MsgTypeError,
} from "../messages/msgTypes";
import { TcpMessageInjector } from "./tcpMessageInjector";

export class TcpConnectionHandler {
  // Pending Hello/Acknowledge handshake resolver
  private connectResolve?: (success: boolean) => void;
  private logger = getLogger("transport.TcpConnectionHandler");

  // ─── Handshake ─────────────────────────────────────────────────────────────

  /**
   * Sends the OPC UA Hello message and waits for the server
   * Acknowledge.  The received messages **must** already be passed to
   * {@link onTcpMessage} before calling this method.
   *
   * @param endpointUrl  The OPC UA endpoint URL (e.g. `"opc.wss://host:4840/"`).
   * @returns `true` on a successful Acknowledge, `false` on a server Error.
   */
  async connect(
    endpointUrl: string
  ): Promise<boolean> {
    const connectionResolverPromise = new Promise<boolean>((resolve) => {
      this.connectResolve = resolve;
    });

    const msg = new MsgHello(
      0,
      this.context.maxRecvBufferSize,
      this.context.maxSendBufferSize,
      0,
      0,
      endpointUrl,
    );

    const bufferWriter = new BinaryWriter();
    msg.encode(bufferWriter);

    this.logger.debug(`Sending Hello message to ${endpointUrl}...`);
    await this.injector.sendMessage(bufferWriter.getData());

    return connectionResolverPromise;
  }

  public onTcpMessage(msg: MsgBase): void {

    switch (msg.header.messageType) {
      case MsgTypeAck:
        this.logger.debug(`Received Ack message during handshake. Resolving connect.`);
        // Both sizes are given from the view of the server.
        this.context.maxSendBufferSize = Math.min(this.context.maxSendBufferSize, (msg as MsgAck).ReceiveBufferSize);
        this.context.maxRecvBufferSize = Math.min(this.context.maxRecvBufferSize, (msg as MsgAck).SendBufferSize);

        if (this.connectResolve) {
          this.connectResolve(true);
          this.connectResolve = undefined;
        }
        break;

      case MsgTypeError:
        this.logger.error("Error message received from server:", msg);
        if (msg instanceof MsgError) {
          this.context.remoteError = new SecureChannelError(
            `Server closed the connection: ${StatusCodeToString(msg.error)} ${msg.reason ?? ""}`.trim(),
            msg.error,
          );
        }
        if (this.connectResolve) {
          this.connectResolve(false);
          this.connectResolve = undefined;
        }
        break;

      default:
        this.logger.error(`Unexpected message type ${msg.header.messageType} during handshake.`);
    }
  }

  constructor(private injector: TcpMessageInjector,
    // todo: namespace mix. How to handle that the max buffer size comes from Ack and is used in SecureChannel?
    private context: SecureChannelContext) {
  }
}
