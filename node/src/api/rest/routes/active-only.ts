import { requireActive } from '../../../common/services/cluster';

/**
 * Route hook of the Accountable Node's write routes: only the active machine accepts a transaction or a multisig
 * record. On a machine that is not active the request is refused before any work is done, with HTTP 503 and the
 * text that tells the client to send it again; behind the one public address the next attempt reaches the active
 * machine. The status is asked at every request.
 */
export async function activeOnly(): Promise<void> {
    requireActive();
}
