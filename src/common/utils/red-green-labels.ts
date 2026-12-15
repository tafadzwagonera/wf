export const RED_GREEN_LABEL_PATTERN = /^\s*(RED|GREEN):/;

export type RedGreenLabel = 'RED' | 'GREEN';

export const redGreenLabel = (text: string): RedGreenLabel | undefined =>
  RED_GREEN_LABEL_PATTERN.exec(text)?.[1] as RedGreenLabel | undefined;
