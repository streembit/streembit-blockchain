// The peer protocol wire types live in streembit-bc-types (p2p.ts), shared with the validators and the read
// mirror; this module only re-exports them for the route handlers and the peer mesh.
export type {
    BlockCursor,
    BlockEnvelope,
    LatestResponse,
    BlockRangeRequest,
    BlockRangeResponse,
    StateDiffRangeResponse
} from 'streembit-bc-types';

import type { LatestResponse } from 'streembit-bc-types';
import type { BlockNotApplied } from '../../../common/types/nodeTypes';

/**
 * The /p2p/latest reply of a node: the shared tip reply, and on a validator the next block of the Accountable
 * Node it could not apply, while that lasts. The field is declared here until it is in streembit-bc-types.
 */
export interface LatestReply extends LatestResponse {
    notApplied?: BlockNotApplied;
}
