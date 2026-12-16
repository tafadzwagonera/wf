import type { CodeReview, ProcessedCodeReview } from '../../common/types/review.schema';
import type { UiDesignScreenshot } from '../../common/types/ui-design-screenshot';

export const CODE_REVIEW_POST_PROCESSOR = 'CodeReviewPostProcessor' as const;
export const UI_SCREENSHOT_ENCODER = 'UiScreenshotEncoder' as const;

export type CodeReviewPostProcessor = (review: CodeReview, diff: string) => ProcessedCodeReview;
export type UiScreenshotEncoder = (paths: string[]) => UiDesignScreenshot[];
