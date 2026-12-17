import entry, { World as Live } from '../dist/worker.js';

export class World extends Live {
  constructor(state, env) {
    super(state, env);
    this.rehearsal = state;
  }

  async fetch(request) {
    if (new URL(request.url).pathname !== '/rehearsal/wipe') return super.fetch(request);
    await this.rehearsal.storage.deleteAll();
    setTimeout(() => this.rehearsal.abort('rehearsal: everything stored was deleted'), 250);
    return new Response('wiped\n');
  }
}

export default entry;
