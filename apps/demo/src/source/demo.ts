import type { EventSource } from '../transcript/types.js';
import { simchainSource } from './simchain.js';

export const demoSource = (): EventSource => simchainSource();
