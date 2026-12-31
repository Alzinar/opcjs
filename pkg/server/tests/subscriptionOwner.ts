import { ChannelSecurity, NodeId } from 'opcjs-base'

import type { SubscriptionOwner } from '../src/subscription/subscription.js'

/** Creates what a Subscription has to know about its Session: by default, of an anonymous user without security. */
export function makeOwner(authenticationToken: NodeId, session: Partial<SubscriptionOwner> = {}): SubscriptionOwner {
  return {
    sessionId: NodeId.newString(1, `Session of ${authenticationToken.toString()}`),
    authenticationToken,
    clientApplicationUri: '',
    roles: [],
    security: ChannelSecurity.none,
    ...session,
  }
}
