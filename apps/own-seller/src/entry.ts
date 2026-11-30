import text from './seller-bundle.txt';
import { OwnSellerObject, setupOf, workerFor, type Env } from './worker.ts';
import type { DurableObjectState } from '../../hosted-sellers/src/worker.ts';

const parsed = (() => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return 'seller-bundle.txt is not JSON';
  }
})();
const setup = setupOf(parsed);

export class OwnSeller extends OwnSellerObject {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, setup);
  }
}

export default workerFor(setup);
