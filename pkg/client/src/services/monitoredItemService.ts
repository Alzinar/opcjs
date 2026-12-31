import {
    ContentFilter, CreateMonitoredItemsRequest, CreateMonitoredItemsResponse, EventFilter,
    ExtensionObject, getLogger, ISecureChannel, MonitoredItemCreateRequest, MonitoringModeEnum,
    MonitoringParameters, NodeId, QualifiedName, ReadValueId, SimpleAttributeOperand, StatusCode, StatusCodeToString,
    TimestampsToReturnEnum,
} from "opcjs-base";
import { AttrIdEventNotifier, AttrIdValue } from "./attributeServiceAttributes";
import { ServiceBase } from "./serviceBase";
import { MonitoringOptions } from "./MonitoringOptions";
import { MAX_MONITORED_ITEMS_PER_CALL_NODE_ID, OperationLimit } from "./operationLimit.js";
import type { FailedItem } from "../subscription/subscription.js";

// https://reference.opcfoundation.org/Core/Part4/v105/docs/5.13.2
export class MonitoredItemService extends ServiceBase {
    private logger = getLogger("services.MonitoredItemService");
    private readonly createLimit: OperationLimit;

    /**
     * Creates monitored items within a subscription (OPC UA Part 4, Section 5.13.2).
     * Sends several requests one after another if the server does not accept as many items in one.
     * @param subscriptionId - ID of the subscription to add monitored items to.
     * @param ids - Array of NodeIds and client handles identifying the items to monitor.
     * @param options - Monitoring options (samplingInterval, queueSize).
     * @returns The items that the server refuses to monitor.
     */
    async createMonitoredItems(
        subscriptionId: number,
        ids: { id: NodeId, handle: number }[],
        options: MonitoringOptions = {},
    ): Promise<FailedItem[]> {
        return this.createItems(
            subscriptionId,
            ids,
            options,
            AttrIdValue,
            ExtensionObject.newEmpty(),
            1000,
            false,
        )
    }

    /**
     * Creates monitored items for EventNotifier Nodes.
     * @param subscriptionId - ID of the subscription to add monitored items to.
     * @param ids - EventNotifier NodeIds and client handles.
     * @param options - Monitoring and event filter options.
     */
    async createEventMonitoredItems(
        subscriptionId: number,
        ids: { id: NodeId, handle: number }[],
        options: { samplingInterval?: number; queueSize?: number; eventFilter?: EventFilter } = {},
    ): Promise<void> {
        const eventFilter = options.eventFilter ?? MonitoredItemService.createDefaultEventFilter()
        // newBinary() uses the datatype NodeId, but ExtensionObjects carry its binary encoding NodeId.
        const filter = new ExtensionObject(
            NodeId.newNumeric(0, eventFilter.getBinaryEncodingId()),
            1,
            eventFilter,
        )
        await this.createItems(
            subscriptionId,
            ids,
            options,
            AttrIdEventNotifier,
            filter,
            0,
            true,
        )
    }

    private async createItems(
        subscriptionId: number,
        ids: { id: NodeId, handle: number }[],
        options: MonitoringOptions,
        attributeId: number,
        filter: ExtensionObject,
        defaultSamplingInterval: number,
        shouldThrowOnItemFailure: boolean,
    ): Promise<FailedItem[]> {
        const { samplingInterval = defaultSamplingInterval, queueSize = 100 } = options
        const items = ids.map((item) => {
            const readValueId = new ReadValueId();
            readValueId.nodeId = item.id;
            readValueId.attributeId = attributeId;
            readValueId.indexRange = '';
            readValueId.dataEncoding = new QualifiedName(0, '');

            const monitoringParameters = new MonitoringParameters();
            monitoringParameters.clientHandle = item.handle;
            monitoringParameters.samplingInterval = samplingInterval;
            monitoringParameters.filter = filter;
            monitoringParameters.queueSize = queueSize;
            monitoringParameters.discardOldest = true;

            const monitoredItemCreateRequest = new MonitoredItemCreateRequest();
            monitoredItemCreateRequest.itemToMonitor = readValueId;
            monitoredItemCreateRequest.monitoringMode = MonitoringModeEnum.Reporting;
            monitoredItemCreateRequest.requestedParameters = monitoringParameters;
            return monitoredItemCreateRequest;
        });

        const failedItems: FailedItem[][] = [];
        for (const part of await this.createLimit.split(items)) {
            failedItems.push(await this.sendItems(subscriptionId, part, shouldThrowOnItemFailure));
        }
        return failedItems.flat();
    }

    private async sendItems(
        subscriptionId: number,
        items: MonitoredItemCreateRequest[],
        shouldThrowOnItemFailure: boolean,
    ): Promise<FailedItem[]> {
        const request = new CreateMonitoredItemsRequest();
        request.requestHeader = this.createRequestHeader();
        request.subscriptionId = subscriptionId;
        request.timestampsToReturn = TimestampsToReturnEnum.Source;
        request.itemsToCreate = items;

        this.logger.debug("Sending CreateMonitoredItemsRequest...");
        const response = await this.issueOnce(request) as CreateMonitoredItemsResponse;
        this.checkServiceResult(response.responseHeader?.serviceResult, 'CreateMonitoredItemsRequest');
        const failedItems = items.flatMap(({ itemToMonitor }, index): FailedItem[] => {
            const statusCode = response.results?.[index]?.statusCode ?? StatusCode.Good;
            return statusCode === StatusCode.Good ? [] : [{ id: itemToMonitor.nodeId, statusCode }];
        });
        for (const { id, statusCode } of failedItems) {
            if (shouldThrowOnItemFailure) {
                throw new Error(`CreateMonitoredItemsRequest failed: ${StatusCodeToString(statusCode)}`);
            }
            this.logger.warn(`Failed to monitor ${id.toString()}: ${StatusCodeToString(statusCode)}`);
        }
        return failedItems;
    }

    private static createDefaultEventFilter(): EventFilter {
        const filter = new EventFilter()
        filter.selectClauses = [
            'EventId',
            'EventType',
            'SourceNode',
            'SourceName',
            'Time',
            'ReceiveTime',
            'Message',
            'Severity',
        ].map((name) => {
            const clause = new SimpleAttributeOperand()
            clause.typeDefinitionId = NodeId.newNumeric(0, 2041)
            clause.browsePath = [new QualifiedName(0, name)]
            clause.attributeId = AttrIdValue
            clause.indexRange = ''
            return clause
        })
        filter.whereClause = new ContentFilter()
        filter.whereClause.elements = []
        return filter
    }

    constructor(authToken: NodeId, secureChannel: ISecureChannel) {
        super(authToken, secureChannel);
        this.createLimit = new OperationLimit(authToken, secureChannel, MAX_MONITORED_ITEMS_PER_CALL_NODE_ID);
    }
}