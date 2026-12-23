/** Commands of the relay in busyEndpoint.ts. A file of its own, since a browser cannot load the relay. */

/**
 * - `RejectHello <n>`: answers the Hello message of the next n connections with
 *   Bad_TcpServerTooBusy. Replies how many connections were still to be rejected before.
 * - `IgnoreHello <n>`: does not answer the next n connections at all.
 * - `FreezeConnections`: stops answering on all open connections, although they stay open. Nothing is
 *   read from them any more either, so not even the closing of a WebSocket is answered or noticed.
 * - `DropConnections`: abruptly ends all connections.
 * - `ConnectionCount`: replies the number of open connections.
 * - `Stop`: closes everything.
 */
const busyCommand = /^(RejectHello \d+|IgnoreHello \d+|FreezeConnections|DropConnections|ConnectionCount|Stop)$/;

/** Whether a line is a command for the relay, and not for the control channel of the server. */
export function isBusyCommand(line: string): boolean {
    return busyCommand.test(line);
}
