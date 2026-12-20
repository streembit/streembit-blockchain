// tests/unit/node/api/command/command.test.ts
// Verifies the operator command channel: a node listens on the local socket named by commandSocket (a Unix domain
// socket on Linux, a named pipe on Windows) and answers POST /command/<name>. A machine of the Accountable Node
// answers status, set-active and set-standby; the two set commands change the machine's status and announce it
// once each; set-active waits for the catch-up, which a listener of the test answers in place of the block
// transport. Every node answers get with the value it stores under one storage key. Every node also answers read-config with the config it has loaded and reload-peers by reading the peers section of its config file again. A validator answers status, get, read-config and reload-peers only. An unknown command is answered 404 with the list of commands. A
// node without commandSocket takes no commands. The client side takes the socket path as a value, as the operator's
// script does: it reads it from the config file without the config service. The test runs the channel of the
// system it runs on.

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from '../../../../helper';
import { setupTests, cleanupTestEnvironment } from '../../../../setup/testEnv';
import { createKeyPair, encodePublicKey, encodeDeterministic, encodeDeterministicJSON } from 'streembit-bc-sdk';
import { SCHEME_ED25519_MLDSA65, NSkey, AssetId } from 'streembit-bc-types';
// Load the transaction module first, as the application does, so the creator module cycle resolves in the same order
import '../../../../../node/src/core/transaction/Transaction';
import * as Store from '../../../../../node/src/storage/index';
import { initRegistry } from '../../../../../node/src/common/services/registry';
import { readCommandSocket } from '../../../../../node/src/common/services/config';
import { initCluster, getNodeStatus, NodeStatus } from '../../../../../node/src/common/services/cluster';
import nodeEvents, { NODE_EVENTS } from '../../../../../node/src/common/services/nodeevents';
import { startCommandChannel, stopCommandChannel, sendCommand, createCommandChannel } from '../../../../../node/src/api/command';
import { windowsPipeAddress } from '../../../../../node/src/api/command/WindowsCommandChannel';
import { unixSocketAddress } from '../../../../../node/src/api/command/UnixCommandChannel';
import { GENESIS_PARENT_HASH } from 'streembit-bc-types';

// One listener for the whole file: the cluster service keeps every registered listener
const announced: NodeStatus[] = [];
nodeEvents.on(NODE_EVENTS.STATUS_CHANGED, status => { announced.push(status); });

// The stand-in for the block transport, which answers the catch-up request before a machine becomes active
let catchUpFailure: string | null = null;
nodeEvents.on(NODE_EVENTS.CATCHUP_REQUEST, (done) => {
    if (catchUpFailure) {
        done(new Error(catchUpFailure));
    } else {
        done(null, 0);
    }
});

// A socket file must be on a file system that supports it: the system's temporary folder
function socketPath(suite: string): string {
    return path.join(os.tmpdir(), `streembit-test-${suite}-${process.pid}.sock`);
}

// The config file setupTests writes for a suite
function configFile(suite: string): string {
    return path.resolve(__dirname, `../../../../fixtures/${suite}-testconfig-runtime.json`);
}

// A validator's config must name an Accountable Node peer
const CREATOR_PEER = { nodeId: 'creator-node', name: 'Creator Node', roles: ['creator', 'public'], baseUrl: 'http://127.0.0.1:19950', publicKey: encodePublicKey(createKeyPair(SCHEME_ED25519_MLDSA65)) };

describe('Operator command channel on a machine of the Accountable Node', () => {
    beforeAll(async () => {
        setupTests('command-an', { commandSocket: socketPath('command-an') });
        await initCluster();
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await startCommandChannel();
    });

    afterAll(async () => {
        await stopCommandChannel();
        await Store.closeStorage();
        cleanupTestEnvironment('command-an');
    });

    it('the config file names the command socket, read without the config service', () => {
        expect(readCommandSocket(configFile('command-an'))).toBe(socketPath('command-an'));
    });

    it('status answers which node this is, that the machine is standby, and the height and tip', async () => {
        const answer = await sendCommand(socketPath('command-an'), 'status');
        expect(answer.status).toBe(200);
        const body = answer.body as Record<string, unknown>;
        expect(body.nodeId).toBe('test-node');
        expect(body.role).toBe('creator');
        expect(body.status).toBe('standby');
        expect(body.height).toBe(0);
        expect(body.tip).toBe(GENESIS_PARENT_HASH);
    });

    it('set-active makes the machine active and announces it once; a second set-active changes nothing', async () => {
        announced.length = 0;
        const first = await sendCommand(socketPath('command-an'), 'set-active');
        expect(first.status).toBe(200);
        expect(first.body).toEqual({ status: 'active' });
        expect(getNodeStatus()).toBe(NodeStatus.ACTIVE);
        expect(announced).toEqual([NodeStatus.ACTIVE]);

        const second = await sendCommand(socketPath('command-an'), 'set-active');
        expect(second.status).toBe(200);
        expect(second.body).toEqual({ status: 'active' });
        expect(announced).toEqual([NodeStatus.ACTIVE]);
        expect(((await sendCommand(socketPath('command-an'), 'status')).body as Record<string, unknown>).status).toBe('active');
    });

    it('set-standby makes the machine standby and announces it once; a second set-standby changes nothing', async () => {
        announced.length = 0;
        const first = await sendCommand(socketPath('command-an'), 'set-standby');
        expect(first.status).toBe(200);
        expect(first.body).toEqual({ status: 'standby' });
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toEqual([NodeStatus.STANDBY]);

        await sendCommand(socketPath('command-an'), 'set-standby');
        expect(announced).toEqual([NodeStatus.STANDBY]);
    });

    it('set-active is refused when the machine cannot catch up: the answer says why and the machine stays standby', async () => {
        announced.length = 0;
        catchUpFailure = 'at height 3, below height 5 reported by http://127.0.0.1:1';
        const answer = await sendCommand(socketPath('command-an'), 'set-active');
        catchUpFailure = null;
        expect(answer.status).not.toBe(200);
        const body = answer.body as Record<string, unknown>;
        expect(body.error).toBe('ERR_SYNC_FAILED');
        expect(String(body.message)).toContain('stays standby: at height 3, below height 5');
        expect(getNodeStatus()).toBe(NodeStatus.STANDBY);
        expect(announced).toHaveLength(0);
    });

    it('an unknown command is answered 404 with the commands of the node', async () => {
        const answer = await sendCommand(socketPath('command-an'), 'reload');
        expect(answer.status).toBe(404);
        const body = answer.body as Record<string, unknown>;
        expect(body.error).toBe('ERR_KEY_NOT_FOUND');
        expect(String(body.message)).toContain('get, read-config, reload-peers, set-active, set-standby, status');
    });

    it('get answers a text value, a JSON record and a block as the node stores them', async () => {
        const balanceKey = NSkey.accountBalance('SSomeAddress', AssetId.SBRIT);
        await Store.put(balanceKey, encodeDeterministic('12.5'));
        await Store.put(NSkey.metaTip(), encodeDeterministic('ab'.repeat(32)));
        await Store.put(NSkey.validatorData('validator1'), encodeDeterministicJSON({ vid: 'validator1', status: 'ACTIVE', deposit: '237.5' }));
        const block = { header: { height: 1, previousHash: GENESIS_PARENT_HASH }, transactions: [{ type: 'TRANSFER', amount: '1' }] };
        await Store.put(NSkey.blockData('cd'.repeat(32)), encodeDeterministicJSON(block));

        const balance = await sendCommand(socketPath('command-an'), 'get', { key: balanceKey });
        expect(balance.status).toBe(200);
        expect(balance.body).toEqual({ key: balanceKey, value: '12.5' });

        const tip = await sendCommand(socketPath('command-an'), 'get', { key: NSkey.metaTip() });
        expect((tip.body as Record<string, unknown>).value).toBe('ab'.repeat(32));

        const record = await sendCommand(socketPath('command-an'), 'get', { key: NSkey.validatorData('validator1') });
        expect((record.body as Record<string, unknown>).value).toEqual({ vid: 'validator1', status: 'ACTIVE', deposit: '237.5' });

        const stored = await sendCommand(socketPath('command-an'), 'get', { key: NSkey.blockData('cd'.repeat(32)) });
        expect((stored.body as Record<string, unknown>).value).toEqual(block);
    });

    it('get answers bytes that are not text as hex', async () => {
        await Store.put('test/bytes', new Uint8Array([255, 254, 0, 1]));
        const answer = await sendCommand(socketPath('command-an'), 'get', { key: 'test/bytes' });
        expect(answer.body).toEqual({ key: 'test/bytes', value: 'fffe0001' });
    });

    it('get answers 404 for a key the store does not hold and refuses a call without a key', async () => {
        const missing = await sendCommand(socketPath('command-an'), 'get', { key: 'acct/SNobody/balance/SBRIT' });
        expect(missing.status).toBe(404);
        expect((missing.body as Record<string, unknown>).error).toBe('ERR_KEY_NOT_FOUND');

        const noKey = await sendCommand(socketPath('command-an'), 'get');
        expect(noKey.status).toBe(400);
        expect(String((noKey.body as Record<string, unknown>).message)).toContain('key=<storage key>');
    });

    it('read-config answers the config the node has loaded, with public key strings as the file writes them', async () => {
        const file = JSON.parse(fs.readFileSync(configFile('command-an'), 'utf8'));
        const answer = await sendCommand(socketPath('command-an'), 'read-config');
        expect(answer.status).toBe(200);
        const body = answer.body as Record<string, any>;
        expect(body.identity).toEqual(file.identity);
        expect(body.peers).toEqual([]);
        expect(body.commandSocket).toBe(socketPath('command-an'));
    });

    it('reload-peers reads the peers of the config file again; a file that fails a check is refused and the peers stay', async () => {
        const file = JSON.parse(fs.readFileSync(configFile('command-an'), 'utf8'));
        file.peers = [CREATOR_PEER];
        fs.writeFileSync(configFile('command-an'), JSON.stringify(file, null, 2), 'utf8');

        const answer = await sendCommand(socketPath('command-an'), 'reload-peers');
        expect(answer.status).toBe(200);
        expect(answer.body).toEqual({ added: ['creator-node'], changed: [], removed: [] });
        expect(((await sendCommand(socketPath('command-an'), 'read-config')).body as Record<string, any>).peers).toEqual([CREATOR_PEER]);

        file.peers = [{ ...CREATOR_PEER, publicKey: 'not a key' }];
        fs.writeFileSync(configFile('command-an'), JSON.stringify(file, null, 2), 'utf8');
        const refused = await sendCommand(socketPath('command-an'), 'reload-peers');
        expect(refused.status === 200).toBe(false);
        expect(String((refused.body as Record<string, unknown>).message)).toContain('peers[0].publicKey');
        expect(((await sendCommand(socketPath('command-an'), 'read-config')).body as Record<string, any>).peers).toEqual([CREATOR_PEER]);
    });

    it('a second node cannot listen on the same command socket', async () => {
        const second = createCommandChannel(socketPath('command-an'));
        let refused = false;
        try {
            await second.start();
            await second.stop();
        } catch {
            refused = true;
        }
        expect(refused).toBe(true);
        // the first node still answers
        expect((await sendCommand(socketPath('command-an'), 'status')).status).toBe(200);
    });
});

describe('Operator command channel on a validator', () => {
    beforeAll(async () => {
        setupTests('command-validator', { role: 'validator', peers: [CREATOR_PEER], commandSocket: socketPath('command-validator') });
        await initCluster();
        await initRegistry();
        Store.configureStorage(await Store.makeStorage('memory', { type: 'memory' }));
        await startCommandChannel();
    });

    afterAll(async () => {
        await stopCommandChannel();
        await Store.closeStorage();
        cleanupTestEnvironment('command-validator');
    });

    it('status answers, with no active or standby status', async () => {
        const answer = await sendCommand(socketPath('command-validator'), 'status');
        expect(answer.status).toBe(200);
        const body = answer.body as Record<string, unknown>;
        expect(body.role).toBe('validator');
        expect(body.status).toBe(null);
        expect(body.height).toBe(0);
    });

    it('has no set-active and no set-standby command', async () => {
        for (const name of ['set-active', 'set-standby']) {
            const answer = await sendCommand(socketPath('command-validator'), name);
            expect(answer.status).toBe(404);
            expect(String((answer.body as Record<string, unknown>).message)).toContain('the commands of this node: get, read-config, reload-peers, status');
        }
    });

    it('get answers on a validator', async () => {
        await Store.put(NSkey.metaBlockCount(), encodeDeterministic('7'));
        const answer = await sendCommand(socketPath('command-validator'), 'get', { key: NSkey.metaBlockCount() });
        expect(answer.status).toBe(200);
        expect(answer.body).toEqual({ key: NSkey.metaBlockCount(), value: '7' });
        await Store.del(NSkey.metaBlockCount());
    });
});

describe('Operator command channel without commandSocket in the config', () => {
    beforeAll(() => {
        setupTests('command-none');
    });

    afterAll(() => cleanupTestEnvironment('command-none'));

    it('starts no channel: nothing listens, and the config file names no command socket', async () => {
        await startCommandChannel();
        expect(readCommandSocket(configFile('command-none'))).toBe(null);
        let code = '';
        try {
            await sendCommand(socketPath('command-none'), 'status');
        } catch (error) {
            code = (error as { code?: string }).code ?? '';
        }
        expect(['ENOENT', 'ECONNREFUSED']).toContain(code);
    });
});

describe('Operator command channel addresses', () => {
    it('the Windows pipe name is under the pipe prefix, made of lower case letters, digits and dashes, and differs per path', () => {
        const a = windowsPipeAddress('./data/devnet/node1.sock');
        const b = windowsPipeAddress('./data/devnet/node1b.sock');
        const prefix = '\\\\.\\pipe\\streembit-';
        expect(a.startsWith(prefix)).toBe(true);
        expect(/^[a-z0-9-]+$/.test(a.slice(prefix.length))).toBe(true);
        expect(a.endsWith('data-devnet-node1-sock')).toBe(true);
        expect(a).not.toBe(b);
    });

    it('the Unix socket address is the absolute path', () => {
        const address = unixSocketAddress('./data/devnet/node1.sock');
        expect(path.isAbsolute(address)).toBe(true);
        expect(address).toBe(path.resolve('./data/devnet/node1.sock'));
    });
});
