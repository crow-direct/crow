import bundle from 'crow-hosted-seller-bundle';
import { HostedSellerObject, setupOf, workerFor, type DurableObjectState, type Env } from './worker.ts';

const setup = setupOf(bundle);

export class HostedSeller extends HostedSellerObject {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, setup);
  }
}

export default workerFor(setup);
