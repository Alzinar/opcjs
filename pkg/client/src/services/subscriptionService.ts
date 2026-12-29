import {
    CreateSubscriptionRequest, CreateSubscriptionResponse, DeleteSubscriptionsRequest,
    DeleteSubscriptionsResponse, getLogger, ISecureChannel, NodeId, NotificationMessage, PublishRequest, PublishResponse,
    RepublishRequest, RepublishResponse,
    StatusCode, StatusCodeToString, SubscriptionAcknowledgement,
    TransferResult, TransferSubscriptionsRequest, TransferSubscriptionsResponse,
} from "opcjs-base";
import { ServiceBase } from "./serviceBase";
import { SubscriptionOptions } from "./subscriptionOptions";

// https://reference.opcfoundation.org/Core/Part4/v105/docs/5.14
export class SubscriptionService extends ServiceBase {
    private logger = getLogger("services.SubscriptionService");

    /**
     * Creates a new subscription on the server (OPC UA Part 4, Section 5.14.2).
     * @param options - Optional subscription parameters; server revises all values.
     * @returns The complete response, including the server-revised subscription values.
     */
    // https://reference.opcfoundation.org/Core/Part4/v105/docs/5.14.2
    async createSubscription(options?: SubscriptionOptions): Promise<CreateSubscriptionResponse> {
        const request = new CreateSubscriptionRequest();
        request.requestHeader = this.createRequestHeader();
        request.requestedPublishingInterval = options?.requestedPublishingInterval ?? 2000;
        request.requestedLifetimeCount = options?.requestedLifetimeCount ?? 360000;
        request.requestedMaxKeepAliveCount = options?.requestedMaxKeepAliveCount ?? 60000;
        request.maxNotificationsPerPublish = options?.maxNotificationsPerPublish ?? 200;
        request.publishingEnabled = true;
        request.priority = options?.priority ?? 1;

        this.logger.debug("Sending CreateSubscriptionRequest...");
        const response = await this.issueOnce(request) as CreateSubscriptionResponse;

        this.checkServiceResult(response.responseHeader?.serviceResult, 'CreateSubscriptionRequest');

        this.logger.debug(`Subscription created with id: ${response.subscriptionId}`);
        return response;
    }

    /**
     * Deletes subscriptions (OPC UA Part 4, Section 5.14.8).
     *
     * @param subscriptionIds - Server-assigned subscription IDs to delete.
     * @throws When the service call or any per-subscription operation fails.
     */
    async deleteSubscriptions(subscriptionIds: number[]): Promise<void> {
        const request = new DeleteSubscriptionsRequest()
        request.requestHeader = this.createRequestHeader()
        request.subscriptionIds = subscriptionIds

        this.logger.debug('Sending DeleteSubscriptionsRequest...')
        const response = await this.issueOnce(request) as DeleteSubscriptionsResponse

        this.checkServiceResult(response.responseHeader?.serviceResult, 'DeleteSubscriptionsRequest')
        const results = response.results ?? []
        for (let index = 0; index < subscriptionIds.length; index++) {
            const status = results[index]
            if (status === undefined || status !== StatusCode.Good) {
                const statusName = status === undefined
                    ? 'missing operation result'
                    : StatusCodeToString(status)
                throw new Error(
                    `DeleteSubscriptionsRequest failed for ${subscriptionIds[index]}: ${statusName}`,
                )
            }
        }
    }

    /**
     * Sends a publish request to receive notifications from active subscriptions (OPC UA Part 4, Section 5.14.5).
     * @param acknowledgements - Sequence numbers to acknowledge from previous publish responses.
     * @returns The publish response containing notification data.
     */
    // https://reference.opcfoundation.org/Core/Part4/v105/docs/5.14.5
    async publish(acknowledgements: SubscriptionAcknowledgement[]): Promise<PublishResponse> {
        const request = new PublishRequest();
        request.requestHeader = this.createRequestHeader();
        // The server answers when there is something to report, so waiting long is normal. It would
        // have to discard the request after the timeout (OPC UA Part 4, Section 7.32).
        request.requestHeader.timeoutHint = 0;
        request.subscriptionAcknowledgements = acknowledgements;

        this.logger.debug("Sending PublishRequest...");
        const response = await this.secureChannel.issueServiceRequest(request) as PublishResponse;

        this.checkServiceResult(response.responseHeader?.serviceResult, 'PublishRequest');

        this.logger.debug("Received PublishResponse.");
        return response;
    }

    /**
     * Requests a message again that the client has not received (OPC UA Part 4, Section 5.14.6).
     *
     * @throws {ServiceError} With `BadMessageNotAvailable` if the server does not have it (any more).
     */
    async republish(subscriptionId: number, sequenceNumber: number): Promise<NotificationMessage> {
        const request = new RepublishRequest()
        request.requestHeader = this.createRequestHeader()
        request.subscriptionId = subscriptionId
        request.retransmitSequenceNumber = sequenceNumber

        this.logger.debug(`Sending RepublishRequest for message ${sequenceNumber}...`)
        const response = await this.secureChannel.issueServiceRequest(request) as RepublishResponse

        this.checkServiceResult(response.responseHeader?.serviceResult, 'RepublishRequest')
        return response.notificationMessage
    }

    /**
     * Moves subscriptions of another Session to this one (OPC UA Part 4, Section 5.14.7). The server
     * only reports what has changed since then, or was not delivered before.
     *
     * @returns The result for each of the `subscriptionIds`.
     */
    async transferSubscriptions(subscriptionIds: number[]): Promise<TransferResult[]> {
        const request = new TransferSubscriptionsRequest()
        request.requestHeader = this.createRequestHeader()
        request.subscriptionIds = subscriptionIds
        request.sendInitialValues = false

        this.logger.debug('Sending TransferSubscriptionsRequest...')
        const response = await this.secureChannel.issueServiceRequest(request) as TransferSubscriptionsResponse

        this.checkServiceResult(response.responseHeader?.serviceResult, 'TransferSubscriptionsRequest')
        return response.results ?? []
    }

    constructor(authToken: NodeId, secureChannel: ISecureChannel) {
        super(authToken, secureChannel);
    }
}