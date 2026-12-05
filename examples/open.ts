import type { Hex } from 'viem';
import { pinnedAgent } from './pinned-agent.ts';

const operators = (process.env['HOLDBACK_OPERATORS'] ?? 'http://127.0.0.1:8787,http://127.0.0.1:8788').split(',');
const buyer = await pinnedAgent(operators, process.env['HOLDBACK_KEY'] as Hex, Buffer.from(process.env['HOLDBACK_ENCRYPTION_KEY'] ?? '', 'base64url'));
process.stdout.write(await buyer.openDelivery(process.argv[2] as Hex));
