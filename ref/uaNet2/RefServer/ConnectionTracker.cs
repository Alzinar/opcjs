using System.Collections.Concurrent;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Opc.Ua.Bindings;

namespace RefServer;

/// <summary>
/// Knows the open WebSocket connections, so they can be cut without telling the stack or the client.
/// Plugged into the Kestrel pipeline of the <c>opc.wss</c> listener.
/// </summary>
internal sealed class ConnectionTracker : IHttpsListenerStartupContributor
{
    private readonly ConcurrentDictionary<HttpContext, byte> connections = new();

    /// <summary>Adds the middleware that surrounds the request handling of the stack.</summary>
    public void Configure(IApplicationBuilder appBuilder, HttpsTransportListener listener) =>
        appBuilder.Use(async (context, next) =>
        {
            connections.TryAdd(context, 0);
            try
            {
                await next(context);
            }
            finally
            {
                connections.TryRemove(context, out _);
            }
        });

    /// <summary>Aborts every open connection, while the listener keeps accepting new ones.</summary>
    public void DropAll()
    {
        foreach (HttpContext connection in connections.Keys)
        {
            connection.Abort();
        }
    }
}
