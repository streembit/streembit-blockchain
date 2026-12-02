// tests/unit/node/app/appstart.test.ts
// Verifies what the application start does when the cluster service announces the machine's status: on active it
// starts the mint scheduler and the lookup client, on standby it stops both, and a machine that becomes active
// again gets both again. The lookup client is seen through its status; the mint scheduler has no status and is
// seen through its start and stop log lines. No request cell exists, so the lookup client calls no worker.

import { describe, it, expect, beforeAll, afterAll, mock } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
import * as Store from '../../../../node/src/storage/index';
import { onNodeStatus } from '../../../../node/src/app/appstart';
import { NodeStatus } from '../../../../node/src/common/services/cluster';
import { initRegistry } from '../../../../node/src/common/services/registry';
import { lookupStatus } from '../../../../node/src/accountable_node/LookupClient';
import { logger } from '../../../../node/src/common/util/logger';

const MINT_STARTED = '[MintScheduler] Starting mint epoch scheduler';
const MINT_STOPPED = '[MintScheduler] Stopped';

describe('Application start: the services that follow the machine status', () => {
    let infos: ReturnType<typeof mock.method>;

    function logged(line: string): number {
        return infos.mock.calls.filter(call => String(call.arguments[0]) === line).length;
    }

    beforeAll(async () => {
        setupTests('appstart', { lookup: { workerUrl: 'http://127.0.0.1:1', pollMs: 60_000 } });
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await initRegistry();
        infos = mock.method(logger, 'info', () => undefined);
    });

    afterAll(async () => {
        // Leaves no timer behind, whatever the last test did
        await onNodeStatus(NodeStatus.STANDBY);
        infos.mock.restore();
        await Store.closeStorage();
        cleanupTestEnvironment('appstart');
    });

    it('starts neither service before a status is announced', () => {
        expect(lookupStatus()).toBe(null);
        expect(logged(MINT_STARTED)).toBe(0);
    });

    it('on active it starts the mint scheduler and the lookup client', async () => {
        await onNodeStatus(NodeStatus.ACTIVE);
        expect(logged(MINT_STARTED)).toBe(1);
        expect(lookupStatus()).not.toBe(null);
        expect(lookupStatus()!.enabled).toBe(true);
    });

    it('on standby it stops both', async () => {
        await onNodeStatus(NodeStatus.STANDBY);
        expect(logged(MINT_STOPPED)).toBe(1);
        expect(lookupStatus()).toBe(null);
    });

    it('on active again it starts both again', async () => {
        await onNodeStatus(NodeStatus.ACTIVE);
        expect(logged(MINT_STARTED)).toBe(2);
        expect(lookupStatus()).not.toBe(null);
    });
});
