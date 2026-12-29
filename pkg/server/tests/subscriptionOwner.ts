import { ChannelSecurity, type NodeId } from 'opcjs-base'

import type { SubscriptionOwner } from '../src/subscription/subscription.js'

/** Creates what a Subscription has to know about its Session: by default, of an anonymous user without security. */
export function makeOwner(authenticationToken: NodeId, session: Partial<SubscriptionOwner> = {}): SubscriptionOwner {
  return { authenticationToken, clientApplicationUri: '', roles: [], security: ChannelSecurity.none, ...session }
}
