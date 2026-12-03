import * as path from 'node:path';
import type { PackageManager } from '../types/detection.schema';

export type PackageManagerChoice
  = | { status: 'installed'; packageManager: PackageManager }
    | { status: 'unavailable'; packageManager: PackageManager; reason: string };

const choices = new Map<string, PackageManagerChoice>();

export const recordPackageManagerChoice = (repoDir: string, choice: PackageManagerChoice): void => {
  choices.set(path.resolve(repoDir), choice);
};

export const getPackageManagerChoice = (repoDir: string): PackageManagerChoice | undefined =>
  choices.get(path.resolve(repoDir));

export const resetPackageManagerChoices = (): void => choices.clear();
