# opcjs-base

Data types, encoding, secured channels and certificate stores for OPC UA in TypeScript, for the browser and Node.js. It is the common base of two packages:

- [opcjs-client](https://www.npmjs.com/package/opcjs-client) connects to OPC UA servers.
- [opcjs-server](https://www.npmjs.com/package/opcjs-server) is an OPC UA server for Node.js.

You need `opcjs-base` next to them for NodeIds, values and status codes. On its own, it can neither connect to a server nor be one.

## Installation

```sh
npm install opcjs-client opcjs-base
npm install opcjs-server opcjs-base
```

Use the same version of all opcjs packages.

## NodeIds

```ts
import { NodeId } from 'opcjs-base'

NodeId.newNumeric(0, 2258)
NodeId.newString(2, 'Temperature')
NodeId.parse('ns=2;s=Temperature').toString() // 'ns=2;s=Temperature'
```

## Values

JavaScript has one type for numbers, OPC UA has ten. The functions `uaSbyte`, `uaByte`, `uaInt16`, `uaUint16`, `uaInt32`, `uaUint32`, `uaInt64`, `uaUint64`, `uaFloat` and `uaDouble` tell which one is meant. The 64 bit integers take a `bigint`:

```ts
import { uaDouble, uaInt32, uaInt64, Variant } from 'opcjs-base'

Variant.newFrom(uaInt32(42))
Variant.newFrom(uaInt64(42n))
Variant.newFrom([uaDouble(1.5), uaDouble(2.5)])
Variant.newFrom('text')
```

`LocalizedText`, `QualifiedName`, `DataValue`, `ExtensionObject` and the structures and enumerations of the OPC UA services are exported as well.

## Status codes

A status code can contain more than its name, for example that values are missing. Compare it with `StatusCodeIs`, not with `===`:

```ts
import { StatusCode, StatusCodeGetFlagBits, StatusCodeIs, StatusCodeToString } from 'opcjs-base'

const statusCode = 0x00000480 // from a subscription

StatusCodeIs(statusCode, StatusCode.Good) // true
StatusCodeToString(statusCode) // 'Good'
StatusCodeGetFlagBits(statusCode).Overflow // true: a queue was full
```

## Errors

| Class | Meaning |
|-------|---------|
| `ServiceError` | The server refused a request; `statusCode` tells why |
| `RequestTimeoutError` | The server did not answer in time |
| `ChannelClosedError` | There is no connection |
| `RequestAbandonedError` | The connection was lost before the answer. The server may have executed the request |
| `SecureChannelError` | The server closed the channel with an error |

## Certificates

`createDefaultCertificateStore()` returns a store for the own certificates and the trusted ones. It uses files in Node.js and IndexedDB in browsers:

```ts
import { createDefaultCertificateStore } from 'opcjs-base'

const store = await createDefaultCertificateStore({ pkiBaseDir: './pki' })
await store.generateOwn({ applicationUri: 'urn:example:MyApp', commonName: 'MyApp' })
```

The READMEs of the client and the server describe how to use it.

## Logging

Client and server write to the console, unless you pass a `loggerFactory` in their configuration:

```ts
import { LoggerFactory } from 'opcjs-base'

const loggerFactory = new LoggerFactory({ defaultLevel: 'WARN' })
```

## Changes

See the [changelog](https://github.com/Alzinar/opcjs/blob/main/CHANGELOG.md).

## License

MIT
