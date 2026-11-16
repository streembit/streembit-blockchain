/**
 * ShadowEngine - Shadow Block Production for Fault Tolerance
 *
 * ARCHITECTURE DECISION (discussed and agreed):
 * ============================================
 * ShadowEngine is NOT a consensus mode like instant or epoch.
 * Instead, it's a SUPPORTING engine that runs alongside the main consensus engine.
 *
 * Bootstrap starts BOTH:
 *   - Main consensus engine (InstantEngine OR EpochEngine based on config)
 *   - ShadowEngine (always running, monitoring for shadow duties)
 *
 * COMMUNICATION PATTERN:
 * =====================
 * Main engines (Instant/Epoch) emit events when they determine a node should act as shadow:
 *   - InstantEngine: When node is 2nd/3rd closest to TX hash
 *   - EpochEngine: When node is in shadow committee for current slot
 *
 * Example flow:
 *   InstantEngine.HandleTransaction(tx) {
 *     const role = this.DetermineRole(tx);
 *     if (role === 'primary') {
 *       // Create block directly
 *     } else if (role === 'shadow') {
 *       this.emit('shadow:prepare', { tx, primaryNode });
 *     }
 *   }
 *
 * SHADOW RESPONSIBILITIES:
 * =======================
 * 1. Monitor primary block producer
 *    - Track expected block creation time
 *    - Detect timeouts/failures
 *
 * 2. Prepare shadow blocks
 *    - Build complete valid block (same as primary would)
 *    - Hold in memory, ready to publish
 *
 * 3. Takeover decision
 *    - If primary fails to produce within timeout
 *    - If primary's block is rejected by network
 *    - Publish shadow block to network
 *
 * 4. Save shadow blocks
 *    - Even if never published, save for audit/analysis
 *    - Useful for debugging consensus issues
 *
 * IMPLEMENTATION TODO:
 * ===================
 * - Listen for 'shadow:prepare' events from consensus engines
 * - Implement PreparesShadowBlock(tx, primaryNode)
 * - Implement MonitorPrimary(primaryNode) with timeout logic
 * - Implement takeover protocol
 * - Store unpublished shadow blocks for audit trail
 * - Handle multiple shadow producers (coordinate who takes over)
 */

import { Engine } from './Engine';
import type { Transaction } from "streembit-bc-types";
import type { Block as _Block } from "streembit-bc-types";

export class ShadowEngine extends Engine {
    // Tracking shadow duties
    private shadowBlock: _Block | null = null;
    private monitorTimeout: NodeJS.Timeout | null = null;
    private shadowBlockTimeout: number = 10000; // 10 seconds default

    constructor() {
        super('shadow'); // Note: 'shadow' as mode for identification only
    }

    /**
     * Initialize shadow engine
     * Sets up listeners for shadow duties from consensus engines
     */
    public async create(): Promise<void> {
        await this.initialize();

        // Listen for shadow duties from consensus engines
        this.on('shadow:prepare', async (data: {
            transaction: Transaction,
            primaryNode: string,
            expectedBlockTime: number
        }) => {
            console.log(`[ShadowEngine] Preparing shadow block, monitoring primary: ${data.primaryNode}`);
            await this.PreparesShadowBlock(data.transaction, data.primaryNode);
            this.MonitorPrimary(data.primaryNode);
        });

        // Listen for network blocks to cancel shadow if primary succeeded
        this.on('network:block_received', (block: _Block) => {
            this.OnPrimaryBlockReceived(block);
        });

        console.log('[ShadowEngine] Initialized and listening for shadow duties');
    }

    /**
     * Prepare a shadow block that matches what primary should create
     */
    private async PreparesShadowBlock(tx: Transaction, primaryNode: string): Promise<void> {
        try {
            // TODO
            void tx;
            console.log(`[ShadowEngine] Shadow block prepared for TX, monitoring ${primaryNode}`);
        } catch (error) {
            console.error('[ShadowEngine] Failed to prepare shadow block:', error);
        }
    }

    /**
     * Monitor primary block producer for timeout/failure
     */
    private MonitorPrimary(primaryNode: string): void {
        // Clear any existing monitor
        if (this.monitorTimeout) {
            clearTimeout(this.monitorTimeout);
        }

        // Set timeout for primary block production
        this.monitorTimeout = setTimeout(async () => {
            console.log(`[ShadowEngine] Primary ${primaryNode} timed out, initiating takeover`);
            await this.InitiateTakeover();
        }, this.shadowBlockTimeout);
    }

    /**
     * Primary succeeded - cancel shadow duties
     */
    private OnPrimaryBlockReceived(block: _Block): void {
        void block;
        //TODO
    }

    /**
     * Take over block production when primary fails
     */
    private async InitiateTakeover(): Promise<void> {
        if (!this.shadowBlock) {
            console.error('[ShadowEngine] No shadow block ready for takeover');
            return;
        }

        try {
            // Submit the shadow block
            await this.SubmitBlock(this.shadowBlock);
            console.log('[ShadowEngine] Shadow block submitted successfully');
        } catch (error) {
            console.error('[ShadowEngine] Failed to submit shadow block:', error);
        } finally {
            this.CancelShadowDuty();
        }
    }

    /**
     * Clean up shadow duty state
     */
    private CancelShadowDuty(): void {
        if (this.monitorTimeout) {
            clearTimeout(this.monitorTimeout);
            this.monitorTimeout = null;
        }

        // Save shadow block for audit even if not published
        if (this.shadowBlock) {
            this.SaveUnpublishedShadowBlock(this.shadowBlock);
        }

        this.shadowBlock = null;
    }

    /**
     * Save shadow blocks that were never published (for audit/debugging)
     */
    private SaveUnpublishedShadowBlock(block: _Block): void {
        // TODO remove void
        void block;
        // TODO: Store shadow block with metadata about why it wasn't published
        console.log('[ShadowEngine] Saving unpublished shadow block for audit');
    }

    // ============= IMPLEMENT ABSTRACT METHODS (mostly not applicable) =============

    public async HandleTransaction(transaction: Transaction): Promise<void> {
        // TODO remove void
        void transaction;
        // Shadow engine doesn't handle transactions directly
        // It only responds to shadow:prepare events from consensus engines
    }

    public GetMaxTransactionsPerBlock(): number {
        // Follows the main consensus engine's rules
        return 0; // Not applicable
    }

    public OnExtendedEvents(): void {
    }

    protected ClearProcessedTransactions(): void { }

    public async BuildBlock(transactions?: Transaction[]): Promise<_Block> {
        void transactions;
        throw new Error("Method not implemented.");
    }
}