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
