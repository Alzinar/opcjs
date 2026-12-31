import type { NodeId, Variant } from 'opcjs-base'

import type { Session } from '../sessions/session.js'

/** Describes an input or output argument of a Method (OPC UA Part 3 §8.6). */
export type MethodArgument = {
  readonly name: string
  /** NodeId of the DataType, which has to exist in the address space. */
  readonly dataType: NodeId
  /** -1 = scalar (default), 1 = one-dimensional array; see OPC UA Part 3 §8.6 for the other values. */
  readonly valueRank?: number
  readonly description?: string
}

/** Tells a {@link MethodHandler} who calls it, and on which Object. */
export type MethodCallContext = {
  /** Session of the client that calls the Method. */
  readonly session: Session
  /** The Object (or ObjectType) that the Method is called on. */
  readonly objectId: NodeId
}

/**
 * Executes a Method.
 *
 * The server only calls it with input arguments that match the definition. Null is passed for a
 * type that can be null, such as String.
 *
 * @returns The output arguments in the defined order; nothing if the Method has none
 * @throws {MethodError} To answer the call with a certain StatusCode. Any other error is logged, and
 * the client gets `Bad_InternalError`.
 */
export type MethodHandler = (
  inputArguments: readonly Variant[],
  context: MethodCallContext,
) => MethodResult | Promise<MethodResult>

/** Output arguments of a Method; nothing if it has none. */
export type MethodResult = readonly Variant[] | void

/** Arguments of a Method, and the function that executes it. */
export type MethodImplementation = {
  readonly inputArguments?: readonly MethodArgument[]
  readonly outputArguments?: readonly MethodArgument[]
  readonly execute: MethodHandler
}
