import type { z } from 'zod';

import type { wfDelegationModeSchema } from './config.schema';

export type DelegationMode = z.infer<typeof wfDelegationModeSchema>;

export const resolveDelegationMode = (stageConfig?: { delegation?: DelegationMode }): DelegationMode =>
  stageConfig?.delegation ?? 'model';
