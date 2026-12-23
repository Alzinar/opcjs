using Opc.Ua;
using Opc.Ua.Bindings;

namespace SecurityRefServer;

/// <summary>
/// Offers every configured security policy on an <c>opc.wss</c> address, like the stack does for
/// <c>opc.tcp</c>. The WebSocket binding of the stack offers only one, although its listener
/// accepts a secure channel for each endpoint that it knows.
/// </summary>
public sealed class MultiPolicyWssListenerFactory : OpcWssTransportListenerFactory, ITransportListenerFactory
{
    /// <summary>
    /// Creates the listener, and adds an endpoint for each policy that the stack left out.
    /// </summary>
    async ValueTask<List<EndpointDescription>> ITransportListenerFactory.CreateServiceHostAsync(
        ServerBase serverBase,
        IDictionary<string, ServiceHost> hosts,
        ApplicationConfiguration configuration,
        ArrayOf<string> baseAddresses,
        ApplicationDescription serverDescription,
        ArrayOf<ServerSecurityPolicy> securityPolicies,
        ICertificateRegistry serverCertificates,
        ICertificateValidatorEx clientCertificateValidator,
        CancellationToken ct)
    {
        List<EndpointDescription> endpoints = await CreateServiceHostAsync(
            serverBase,
            hosts,
            configuration,
            baseAddresses,
            serverDescription,
            securityPolicies,
            serverCertificates,
            clientCertificateValidator,
            ct);

        // The listener keeps a reference to this list, so it accepts the added endpoints as well.
        foreach (EndpointDescription offered in endpoints
            .Where(endpoint => endpoint.TransportProfileUri == Profiles.UaWssTransport)
            .ToList())
        {
            foreach (ServerSecurityPolicy policy in securityPolicies)
            {
                if (policy.SecurityMode == offered.SecurityMode &&
                    policy.SecurityPolicyUri == offered.SecurityPolicyUri)
                {
                    continue;
                }

                var endpoint = (EndpointDescription)offered.Clone();
                endpoint.SecurityMode = policy.SecurityMode;
                endpoint.SecurityPolicyUri = policy.SecurityPolicyUri;
                endpoints.Add(endpoint);
            }
        }

        return endpoints;
    }
}
