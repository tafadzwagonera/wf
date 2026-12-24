import type { DelegationMode } from '../common/types/investigation.types';

export const DEFAULT_DELEGATION_MODE: DelegationMode = 'model';
/** Caps the claims one investigation identifies and verifies. Unmeasured default: no reason was recorded for 12. */
export const MAX_CLAIMS = 12;
export const INVESTIGATION_CONCURRENCY = 4;
export const CLI_BACKEND_CONCURRENCY = 1;
export const MAX_SYNTHESIS_ATTEMPTS = 2;
export const MAX_REPORT_SUMMARY_CHARS = 1200;
