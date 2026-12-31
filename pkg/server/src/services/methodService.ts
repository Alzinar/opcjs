import {
  CallMethodResult,
  CallResponse,
  DiagnosticInfo,
  NodeClassEnum,
  NodeId,
  PermissionFlags,
  StatusCode,
  StatusCodeToString,
  Variant,
  getLogger,
} from 'opcjs-base'
import type { CallMethodRequest, CallRequest, ILogger, ServiceFault } from 'opcjs-base'

import { matchValueType } from '../addressSpace/dataTypes.js'
import type { IAddressSpace } from '../addressSpace/iAddressSpace.js'
import { AttributeId, MethodNode } from '../addressSpace/node.js'
import type { OpcUaNode } from '../addressSpace/node.js'
import { ReferenceTypeIds } from '../addressSpace/wellKnownIds.js'
import { MethodError } from '../methods/methodError.js'
import type { MethodArgument, MethodImplementation } from '../methods/methodImplementation.js'
import { checkAccess } from '../security/accessControl.js'
import type { Session } from '../sessions/session.js'
import { makeResponseHeader, makeServiceFault } from './responseHeader.js'

const HAS_COMPONENT = NodeId.newNumeric(0, ReferenceTypeIds.HasComponent)
const HAS_SUBTYPE = NodeId.newNumeric(0, ReferenceTypeIds.HasSubtype).toString()
const HAS_TYPE_DEFINITION = NodeId.newNumeric(0, ReferenceTypeIds.HasTypeDefinition).toString()

const SEVERITY_BAD = 0x8000_0000

/**
 * Handles the OPC UA `Call` service, which executes Methods.
 *
 * @see OPC UA Part 4 §5.12.2
 */
export class MethodService {
  private readonly logger: ILogger

  constructor(private readonly addressSpace: IAddressSpace) {
    this.logger = getLogger('services.MethodService')
  }

  /**
   * Handles `CallRequest` → `CallResponse`. The Methods are executed one after the other, in the
   * order of the request.
   *
   * @param request - Decoded `CallRequest` from the client
   * @param session - Validated session, which is passed to the Methods
   */
  async call(request: CallRequest, session: Session): Promise<CallResponse | ServiceFault> {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const methodsToCall = request.methodsToCall ?? []
    if (methodsToCall.length === 0) {
      return makeServiceFault(requestHandle, StatusCode.BadNothingToDo)
    }

    const results: CallMethodResult[] = []
    const diagnosticInfos: DiagnosticInfo[] = []
    for (const methodToCall of methodsToCall) {
      const explain = (additionalInfo?: string): void => {
        diagnosticInfos[results.length] = new DiagnosticInfo({ additionalInfo })
      }
      explain()
      results.push(await this.callMethod(methodToCall, session, explain))
    }

    const response = new CallResponse()
    response.responseHeader = makeResponseHeader(requestHandle)
    response.results = results
    response.diagnosticInfos = diagnosticInfos
    return response
  }

  /** @param explain - Sets the explanation of an error for the client. */
  private async callMethod(
    request: CallMethodRequest,
    session: Session,
    explain: (message?: string) => void,
  ): Promise<CallMethodResult> {
    const { objectId, methodId } = request
    const objectNode = this.addressSpace.getNode(objectId)
    if (objectNode === undefined) {
      return makeResult(StatusCode.BadNodeIdUnknown)
    }
    if (objectNode.nodeClass !== NodeClassEnum.Object && objectNode.nodeClass !== NodeClassEnum.ObjectType) {
      return makeResult(StatusCode.BadNodeIdInvalid)
    }
    const method = this.findMethod(objectNode, methodId)
    if (method === undefined) {
      return makeResult(StatusCode.BadMethodInvalid)
    }
    if (method.read(AttributeId.Executable).value?.value !== true) {
      return makeResult(StatusCode.BadNotExecutable)
    }
    if (method.read(AttributeId.UserExecutable).value?.value !== true) {
      return makeResult(StatusCode.BadUserAccessDenied)
    }
    for (const nodeId of [objectId, method.nodeId]) {
      const access = checkAccess(this.addressSpace, session, nodeId, PermissionFlags.Call)
      if (access !== StatusCode.Good) {
        return makeResult(access)
      }
    }
    const { implementation } = method
    if (implementation === undefined) {
      return makeResult(StatusCode.BadNotSupported)
    }

    const inputArguments = this.checkInputArguments(implementation, request.inputArguments ?? [])
    if (inputArguments instanceof CallMethodResult) {
      return inputArguments
    }
    try {
      const outputArguments = (await implementation.execute(inputArguments, { session, objectId })) ?? []
      return this.isValidOutput(method, implementation, outputArguments)
        ? makeResult(StatusCode.Good, outputArguments)
        : makeResult(StatusCode.BadInternalError)
    } catch (error) {
      if (error instanceof MethodError) {
        explain(error.details.clientMessage)
      }
      return this.makeErrorResult(method, implementation, error)
    }
  }

  /**
   * Finds the Method in the Object, in its ObjectType, or in a supertype of it. Clients may also
   * pass the Method of the ObjectType to call the one of the Object.
   */
  private findMethod(objectNode: OpcUaNode, methodId: NodeId): MethodNode | undefined {
    const isRequested = (method: MethodNode): boolean => method.nodeId.toString() === methodId.toString()
    const ownMethods = this.getMethods(objectNode)
    const ownMethod = ownMethods.find(isRequested)
    if (ownMethod !== undefined) {
      return ownMethod
    }

    const seen = new Set<string>()
    let typeNode = this.follow(objectNode, HAS_TYPE_DEFINITION, true) ?? this.follow(objectNode, HAS_SUBTYPE, false)
    while (typeNode !== undefined && !seen.has(typeNode.nodeId.toString())) {
      seen.add(typeNode.nodeId.toString())
      const typeMethod = this.getMethods(typeNode).find(isRequested)
      if (typeMethod !== undefined) {
        const { name, namespaceIndex } = typeMethod.browseName
        return (
          ownMethods.find(
            ({ browseName }) => browseName.name === name && browseName.namespaceIndex === namespaceIndex,
          ) ?? typeMethod
        )
      }
      typeNode = this.follow(typeNode, HAS_SUBTYPE, false)
    }
    return undefined
  }

  private getMethods(node: OpcUaNode): MethodNode[] {
    return node
      .getReferences()
      .filter(
        reference =>
          reference.isForward && this.addressSpace.isSameOrSubtypeOf(reference.referenceTypeId, HAS_COMPONENT),
      )
      .map(reference => this.addressSpace.getNode(reference.targetNodeId))
      .filter(target => target instanceof MethodNode)
  }

  private follow(node: OpcUaNode, referenceTypeId: string, isForward: boolean): OpcUaNode | undefined {
    const reference = node
      .getReferences()
      .find(({ referenceTypeId: id, isForward: direction }) => direction === isForward && id.toString() === referenceTypeId)
    return reference && this.addressSpace.getNode(reference.targetNodeId)
  }

  /** Returns the input arguments for the Method, or the result that tells the client what is wrong with them. */
  private checkInputArguments(
    { inputArguments: definitions = [] }: MethodImplementation,
    values: readonly Variant[],
  ): readonly Variant[] | CallMethodResult {
    if (values.length < definitions.length) {
      return makeResult(StatusCode.BadArgumentsMissing)
    }
    if (values.length > definitions.length) {
      return makeResult(StatusCode.BadTooManyArguments)
    }
    const matched = definitions.map((definition, index) => this.matchArgument(definition, values[index]))
    const valid = matched.filter(value => value !== undefined)
    if (valid.length === matched.length) {
      return valid
    }
    const result = makeResult(StatusCode.BadInvalidArgument)
    result.inputArgumentResults = matched.map(value =>
      value === undefined ? StatusCode.BadTypeMismatch : StatusCode.Good,
    )
    return result
  }

  /** Protects clients, which rely on the definition, from mistakes in the Method. */
  private isValidOutput(
    method: MethodNode,
    { outputArguments: definitions = [] }: MethodImplementation,
    values: readonly Variant[],
  ): boolean {
    if (values.length !== definitions.length) {
      this.logger.error(
        `Method ${method.nodeId.toString()} returned ${values.length} instead of ${definitions.length} output argument(s)`,
      )
      return false
    }
    const invalid = definitions.find((definition, index) => this.matchArgument(definition, values[index]) === undefined)
    if (invalid !== undefined) {
      this.logger.error(`Method ${method.nodeId.toString()} returned a wrong type for "${invalid.name}"`)
    }
    return invalid === undefined
  }

  private matchArgument(definition: MethodArgument, value: Variant): Variant | undefined {
    return matchValueType(this.addressSpace, value, definition)
  }

  private makeErrorResult(method: MethodNode, implementation: MethodImplementation, error: unknown): CallMethodResult {
    const name = method.nodeId.toString()
    if (!(error instanceof MethodError)) {
      this.logger.error(`Method ${name} failed unexpectedly`, error)
      return makeResult(StatusCode.BadInternalError)
    }

    const { statusCode, details } = error
    this.logger.debug(`Method ${name} failed with ${StatusCodeToString(statusCode)}: ${error.message}`)
    const isBad = (statusCode & SEVERITY_BAD) !== 0
    if (!isBad && details.outputArguments !== undefined) {
      return this.isValidOutput(method, implementation, details.outputArguments)
        ? makeResult(statusCode, details.outputArguments)
        : makeResult(StatusCode.BadInternalError)
    }
    const result = makeResult(statusCode)
    if (statusCode === StatusCode.BadInvalidArgument && details.inputArgumentResults !== undefined) {
      // The list has to have the size of the input arguments.
      result.inputArgumentResults = (implementation.inputArguments ?? []).map(
        (_, index) => details.inputArgumentResults?.[index] ?? StatusCode.Good,
      )
    }
    return result
  }
}

function makeResult(statusCode: StatusCode, outputArguments: readonly Variant[] = []): CallMethodResult {
  const result = new CallMethodResult()
  result.statusCode = statusCode
  result.inputArgumentResults = []
  result.inputArgumentDiagnosticInfos = []
  result.outputArguments = [...outputArguments]
  return result
}
