import type { BeatTranscript, EventSource } from '../transcript/types.js';
import { simchainSource } from './simchain.js';

const source = simchainSource();
const cache = new Map<number, Promise<BeatTranscript>>();

export function measured(beat: number): Promise<BeatTranscript> {
  let t = cache.get(beat);
  if (!t) {
    t = source.run(beat);
    cache.set(beat, t);
  }
  return t;
}

export async function allMeasured(): Promise<BeatTranscript[]> {
  const out: BeatTranscript[] = [];
  for (const b of source.beats()) out.push(await measured(b));
  return out;
}

export const measuredSource = (): EventSource => ({ name: source.name, beats: () => source.beats(), run: measured });
