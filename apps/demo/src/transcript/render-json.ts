import type { BeatTranscript } from './types.js';
import { safeJson } from '@holdback/testkit';

export const renderJson = (t: BeatTranscript): string => `${safeJson(t)}\n`;
