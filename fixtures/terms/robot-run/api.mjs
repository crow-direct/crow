// api.mjs: answers the seller adapter for one run with files. Change the price. It listens on this machine only.
import { createServer } from 'node:http';
const PRICE = '25000000'; // base units: 25.00 tUSDC
const operator = (process.env.HOLDBACK_OPERATORS ?? 'https://api.crow.direct').split(',')[0];
const token = (await (await fetch(`${operator}/.well-known/holdback.json`)).json()).demo.token.id;
createServer((req, res) => {
  req.resume();
  const answer = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (req.url === '/quote') answer(200, { quoteId: 'run', price: { token, amount: PRICE } });
  else if (req.url === '/jobs') answer(200, { jobId: 'run' });
  else answer(202, { state: 'running' }); // files.mjs delivers, so the adapter never gets the work from here
}).listen(8941, '127.0.0.1', () => console.log('Ready for serve.mjs on port 8941.'));
