const sub = process.argv[2];
if (sub === 'setup' || sub === 'ready' || sub === 'request' || sub === 'wait') await import('./vault-setup.ts');
else if (sub === 'pay-rejected' || sub === 'split' || sub === 'send-approved') await import('./vault-rejected.ts');
else await import('./vault-buy.ts');
