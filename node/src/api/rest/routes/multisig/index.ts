import type { FastifyInstance } from 'fastify';

import { createPeerAuthHook } from '../../auth/peer-auth';
import { activeOnly } from '../active-only';
import {
    refuseAfterBootstrap,
    handleMultisigList,
    handleMultisigSignature,
    handlePublicMultisigCreate,
    handlePublicMultisigList,
    handlePublicMultisigGet,
    handlePublicMultisigSignature,
    handlePublicMultisigSubmit
} from './handlers';
import type {
    MultisigListContext,
    MultisigSignatureContext,
    PublicMultisigCreateContext,
    PublicMultisigListContext,
    PublicMultisigGetContext,
    PublicMultisigSignatureContext,
    PublicMultisigSubmitContext
} from './handlers';

/** Peer routes: the validators' signatures for the genesis approval, during the bootstrap only */
export const MULTISIG_ROUTES = {
    list: '/multisig/list',
    signature: '/multisig/signature'
} as const;

/** Public routes: signature collection for a multisig contract call, for the wallets and the CLI */
export const PUBLIC_MULTISIG_ROUTES = {
    create: '/api/v1/multisig',
    list: '/api/v1/multisig',
    get: '/api/v1/multisig/:id',
    signature: '/api/v1/multisig/:id/signatures',
    submit: '/api/v1/multisig/:id/submit'
} as const;

/**
 * Multisig routes: signature collection for multisig transactions in the pending multisig store, which checks
 * each signature against the record's signers.
 * The peer routes serve the bootstrap (the validators sign the genesis approval) and are refused after it.
 * The public routes need no peer authentication: a request is parked only with its sender's signature and every
 * uploaded signature is verified against the record, so the signatures are the authorisation.
 */
export function registerMultisigRoutes(fastify: FastifyInstance): void {
    const peerOnly = [createPeerAuthHook(['creator', 'validator']), refuseAfterBootstrap];

    // The routes that write a record or submit a transaction are accepted by the active machine only (activeOnly);
    // the list and get routes are reads
    fastify.post<MultisigListContext>(MULTISIG_ROUTES.list, { preHandler: peerOnly }, handleMultisigList);
    fastify.post<MultisigSignatureContext>(MULTISIG_ROUTES.signature, { preHandler: [...peerOnly, activeOnly] }, handleMultisigSignature);

    fastify.post<PublicMultisigCreateContext>(PUBLIC_MULTISIG_ROUTES.create, { preHandler: activeOnly }, handlePublicMultisigCreate);
    fastify.get<PublicMultisigListContext>(PUBLIC_MULTISIG_ROUTES.list, handlePublicMultisigList);
    fastify.get<PublicMultisigGetContext>(PUBLIC_MULTISIG_ROUTES.get, handlePublicMultisigGet);
    fastify.post<PublicMultisigSignatureContext>(PUBLIC_MULTISIG_ROUTES.signature, { preHandler: activeOnly }, handlePublicMultisigSignature);
    fastify.post<PublicMultisigSubmitContext>(PUBLIC_MULTISIG_ROUTES.submit, { preHandler: activeOnly }, handlePublicMultisigSubmit);
}
