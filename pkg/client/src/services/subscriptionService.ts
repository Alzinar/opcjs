import {
    CreateSubscriptionRequest, CreateSubscriptionResponse, DeleteSubscriptionsRequest,
    DeleteSubscriptionsResponse, getLogger, ISecureChannel, NodeId, PublishRequest, PublishResponse,
    StatusCode, StatusCodeToString, SubscriptionAcknowledgement,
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
        const response = await this.secureChannel.issueServiceRequest(request) as CreateSubscriptionResponse;

        const serviceResult = response.responseHeader?.serviceResult;
        if (serviceResult !== undefined && serviceResult !== StatusCode.Good) {
            throw new Error(`CreateSubscriptionRequest failed: ${StatusCodeToString(serviceResult)}`);
        }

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
        const response = await this.secureChannel.issueServiceRequest(request) as DeleteSubscriptionsResponse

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
        request.subscriptionAcknowledgements = acknowledgements;

        this.logger.debug("Sending PublishRequest...");
        const response = await this.secureChannel.issueServiceRequest(request) as PublishResponse;

        const serviceResult = response.responseHeader?.serviceResult;
        if (serviceResult !== undefined && serviceResult !== StatusCode.Good) {
            throw new Error(`PublishRequest failed: ${StatusCodeToString(serviceResult)}`);
        }

        this.logger.debug("Received PublishResponse.");
        return response;
    }

    constructor(authToken: NodeId, secureChannel: ISecureChannel) {
        super(authToken, secureChannel);
    }
}