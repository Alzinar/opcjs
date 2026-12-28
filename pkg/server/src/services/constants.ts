/** URIs of the transport profiles that the server supports (OPC UA Part 7). */
export const TRANSPORT_PROFILE_WS = 'http://opcfoundation.org/UA-Profile/Transport/wss-uasc-uabinary'
export const TRANSPORT_PROFILE_TCP = 'http://opcfoundation.org/UA-Profile/Transport/uatcp-uasc-uabinary'

/** Most Methods that a client may call with one request; also the value of `OperationLimits/MaxNodesPerMethodCall`. */
export const MAX_NODES_PER_METHOD_CALL = 1000
