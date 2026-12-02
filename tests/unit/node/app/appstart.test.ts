// tests/unit/node/app/appstart.test.ts
// Verifies what the application start does when the cluster service announces the machine's status: on active it
// starts the validator service, the mint scheduler and the lookup client, on standby it stops them, and a machine
// that becomes active again gets them again. When the validator service cannot start, the failure is logged and
// the two others are not started. The validator service and the lookup client are seen through their status; the
// mint scheduler has no status and is seen through its start and stop log lines. The test config has no validator
// peer, so the validator service probes nobody; no request cell exists, so the lookup client calls no worker.

import { describe, it, expect, beforeAll, afterAll, mock } from '../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../setup/testEnv';
import * as Store from '../../../../node/src/storage/index';
import { onNodeStatus } from '../../../../node/src/app/appstart';
import { NodeStatus } from '../../../../node/src/common/services/cluster';
import { initRegistry } from '../../../../node/src/common/services/registry';
import { writeBootstrapPolicy } from '../../../../node/src/core/utils/genesis_helper';
import { getValidatorAvailability } from '../../../../node/src/consensus/validators/ValidatorService';
import { lookupStatus } from '../../../../node/src/accountable_node/LookupClient';
import { logger } from '../../../../node/src/common/util/logger';

const MINT_STARTED = '[MintScheduler] Starting mint epoch scheduler';
const MINT_STOPPED = '[MintScheduler] Stopped';
const LOOKUP = { workerUrl: 'http://127.0.0.1:1', pollMs: 60_000 };

type LoggerMock = ReturnType<typeof mock.method>;

function count(calls: LoggerMock, matches: (line: string) => boolean): number {
    return calls.mock.calls.filter(call => matches(String(call.arguments[0]))).length;
}

describe('Application start: the services that follow the machine status', () => {
    let infos: LoggerMock;
    let warnings: LoggerMock;

    beforeAll(async () => {
        setupTests('appstart', { lookup: LOOKUP });
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await initRegistry();
        // The validator service takes its candidates from the bootstrap policy while the bootstrap is open
        await writeBootstrapPolicy();
        infos = mock.method(logger, 'info', () => undefined);
        // The policy's validators have no peer entry in the test config: the service warns and builds no provider
        warnings = mock.method(logger, 'warn', () => undefined);
    });

    afterAll(async () => {
        // Leaves no timer behind, whatever the last test did
        await onNodeStatus(NodeStatus.STANDBY);
        infos.mock.restore();
        warnings.mock.restore();
        await Store.closeStorage();
        cleanupTestEnvironment('appstart');
    });

    it('starts no service before a status is announced', () => {
        expect(getValidatorAvailability()).toBe(null);
        expect(lookupStatus()).toBe(null);
        expect(count(infos, line => line === MINT_STARTED)).toBe(0);
    });

    it('on active it starts the validator service, the mint scheduler and the lookup client', async () => {
        await onNodeStatus(NodeStatus.ACTIVE);
        expect(getValidatorAvailability()).not.toBe(null);
        expect(count(infos, line => line === MINT_STARTED)).toBe(1);
        expect(lookupStatus()).not.toBe(null);
        expect(lookupStatus()!.enabled).toBe(true);
    });

    it('on standby it stops the three', async () => {
        await onNodeStatus(NodeStatus.STANDBY);
        expect(getValidatorAvailability()).toBe(null);
        expect(count(infos, line => line === MINT_STOPPED)).toBe(1);
        expect(lookupStatus()).toBe(null);
    });

    it('on active again it starts the three again', async () => {
        await onNodeStatus(NodeStatus.ACTIVE);
        expect(getValidatorAvailability()).not.toBe(null);
        expect(count(infos, line => line === MINT_STARTED)).toBe(2);
        expect(lookupStatus()).not.toBe(null);
    });
});

describe('Application start: the validator service cannot start', () => {
    let infos: LoggerMock;
    let errors: LoggerMock;

    beforeAll(async () => {
        // A store without a bootstrap policy and without an ACTIVE validator: the validator service has no candidate
        setupTests('appstart-no-validator', { lookup: LOOKUP });
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await initRegistry();
        infos = mock.method(logger, 'info', () => undefined);
        errors = mock.method(logger, 'error', () => undefined);
    });

    afterAll(async () => {
        await onNodeStatus(NodeStatus.STANDBY);
        infos.mock.restore();
        errors.mock.restore();
        await Store.closeStorage();
        cleanupTestEnvironment('appstart-no-validator');
    });

    it('logs the failure, does not throw, and starts neither the mint scheduler nor the lookup client', async () => {
        await onNodeStatus(NodeStatus.ACTIVE);
        expect(count(errors, line => line.startsWith('[appstart] The services of the active status failed to start or stop') && line.includes('No ACTIVE validator'))).toBe(1);
        expect(count(infos, line => line === MINT_STARTED)).toBe(0);
        expect(lookupStatus()).toBe(null);
    });
});
