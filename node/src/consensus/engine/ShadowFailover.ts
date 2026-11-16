/**
 * Shadow Block Creators Failover - Decision Helpers for Instant mode or Epoch Slot Takeover
 * 
 * This module provides tiny failover decision helpers that the Engine
 * calls while monitoring a slot. They answer simple questions like:
 * - Should we abort shadow preparation?
 * - Which block should we prefer if multiple exist?
 * 
 * The Engine owns orchestration and state management; this module
 * only provides deterministic decision functions.
 * 
 * Service pattern implementation - no dependency injection
 */


import { Block as _Block} from "streembit-bc-types";
import { logger } from "../../common/util/logger";

// TS6133 compiler error workaround
// TODO: Remove if getSequence is used in future implementation
void logger; 
