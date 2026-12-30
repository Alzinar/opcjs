import {
    DataValue, DiagnosticDetails, DiagnosticInfo, getLogger, ISecureChannel, NodeId, QualifiedName, ReadRequest, ReadResponse,
    ReadValueId, resolveDiagnosticInfo, StatusCode, TimestampsToReturnEnum, Variant, WriteRequest, WriteResponse, WriteValue,
} from 'opcjs-base'

import { AttrIdValue } from './attributeServiceAttributes.js'
import { MAX_NODES_PER_READ_NODE_ID, OperationLimit } from './operationLimit.js'
import { ServiceBase } from './serviceBase.js'

type ReadResult = {
    statusCode: number, value: unknown, diagnosticInfo?: DiagnosticInfo, diagnostics?: DiagnosticDetails
}

// https://reference.opcfoundation.org/Core/Part4/v105/docs/5.10.2
export class AttributeService extends ServiceBase {
    private logger = getLogger("services.AttributeService");
    private readonly readLimit: OperationLimit;

    /**
     * Reads the Value attribute of one or more Nodes (OPC UA Part 4, Section 5.10.2).
     * Sends several requests one after another if the server does not accept as many Nodes in one.
     * @param nodeIds - NodeIds of the Nodes to read.
     * @param maxAge - Maximum age of the cached value in milliseconds the server may return. 0 = always current value.
     * @param timestampsToReturn - Which timestamps to include in results. Default: Source.
     * @param returnDiagnostics - Bitmask of diagnostic fields to request (OPC UA Part 4, §7.15). Default: 0.
     * @returns Array of results containing value, raw status code, and optional diagnostic info, one per requested NodeId.
     */
    async ReadValue(
        nodeIds: NodeId[],
        maxAge: number = 0,
        timestampsToReturn: TimestampsToReturnEnum = TimestampsToReturnEnum.Source,
        returnDiagnostics = 0,
        requestHandle?: number,
    ): Promise<ReadResult[]> {
        const parts = await this.readLimit.split(nodeIds, requestHandle);
        const results: ReadResult[][] = [];
        for (const part of parts) {
            const attributes = part.map(nodeId => ({ nodeId, attributeId: AttrIdValue }));
            const response = await this.issueRead(attributes, maxAge, timestampsToReturn, returnDiagnostics, requestHandle);
            const partResults = (response.results ?? []).map((dataValue, i) => ({
                statusCode: dataValue.statusCode ?? StatusCode.Good,
                value: dataValue.value as unknown,
                diagnosticInfo: response.diagnosticInfos?.[i],
                diagnostics: resolveDiagnosticInfo(response.diagnosticInfos?.[i], response.responseHeader?.stringTable),
            }));
            // Otherwise, the results of the following parts would belong to the wrong Nodes.
            if (parts.length > 1 && partResults.length !== part.length) {
                throw new Error(`ReadRequest failed: ${partResults.length} results for ${part.length} Nodes`);
            }
            results.push(partResults);
        }
        return results.flat();
    }

    /**
     * Reads some Attributes in one request, which must not have more of them than servers usually accept.
     * @returns One DataValue per Attribute. The caller has to check their status.
     */
    async readAttributes(attributes: { nodeId: NodeId, attributeId: number }[]): Promise<DataValue[]> {
        return (await this.issueRead(attributes, 0, TimestampsToReturnEnum.Neither, 0)).results ?? [];
    }

    private async issueRead(
        attributes: { nodeId: NodeId, attributeId: number }[],
        maxAge: number,
        timestampsToReturn: TimestampsToReturnEnum,
        returnDiagnostics: number,
        requestHandle?: number,
    ): Promise<ReadResponse> {
        const readValueIds = attributes.map(({ nodeId, attributeId }) => {
            const readValueId = new ReadValueId();
            readValueId.nodeId = nodeId;
            readValueId.attributeId = attributeId;
            readValueId.indexRange = '';
            readValueId.dataEncoding = new QualifiedName(0, ''); // empty per OPC UA Part 4 §7.28 — no longer used
            return readValueId;
        });

        const request = new ReadRequest();
        request.requestHeader = this.createRequestHeader(returnDiagnostics, requestHandle);
        request.maxAge = maxAge;
        request.timestampsToReturn = timestampsToReturn;
        request.nodesToRead = readValueIds;

        this.logger.debug("Sending ReadRequest...");
        const response = await this.secureChannel.issueServiceRequest(request) as ReadResponse;

        this.checkServiceResult(response.responseHeader?.serviceResult, 'ReadRequest')
        return response;
    }

    /**
     * Writes the Value attribute of one or more Nodes (OPC UA Part 4, Section 5.10.4).
     * @param writes - NodeIds paired with the Variant to write to each one.
     * @param returnDiagnostics - Bitmask of diagnostic fields to request (OPC UA Part 4, §7.15). Default: 0.
     * @returns One result per write, holding the raw status code and optional diagnostic info.
     */
    async WriteValue(
        writes: { nodeId: NodeId, value: Variant }[],
        returnDiagnostics = 0,
        requestHandle?: number,
    ): Promise<{ statusCode: number, diagnosticInfo?: DiagnosticInfo }[]> {
        const nodesToWrite = writes.map(w => {
            const writeValue = new WriteValue();
            writeValue.nodeId = w.nodeId;
            writeValue.attributeId = AttrIdValue;
            writeValue.indexRange = '';
            writeValue.value = new DataValue(w.value);
            return writeValue;
        });

        const request = new WriteRequest();
        request.requestHeader = this.createRequestHeader(returnDiagnostics, requestHandle);
        request.nodesToWrite = nodesToWrite;

        this.logger.debug("Sending WriteRequest...");
        const response = await this.issueOnce(request) as WriteResponse;

        this.checkServiceResult(response.responseHeader?.serviceResult, 'WriteRequest')

        const diagInfos = response.diagnosticInfos ?? []
        return (response.results ?? []).map((statusCode, i) => ({
            statusCode: statusCode ?? StatusCode.Good,
            diagnosticInfo: diagInfos[i],
        }));
    }

    constructor(authToken: NodeId, secureChannel: ISecureChannel) {
        super(authToken, secureChannel);
        this.readLimit = new OperationLimit(authToken, secureChannel, MAX_NODES_PER_READ_NODE_ID);
    }
}