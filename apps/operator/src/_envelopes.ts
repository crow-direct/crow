import { keysForDelivery, type ContentKey } from '@holdback/core/crypto';

export const envelopesOf = (key: ContentKey, id: string, recipients: Array<{ address: string; encryptionPublicKey: string }>) => {
  const [buyer, ...adjudicators] = [recipients.at(-1)!, ...recipients.slice(0, -1)];
  const deal = { id: id as `0x${string}`, buyer: buyer.address as `0x${string}`, buyerEncryptionPublicKey: buyer.encryptionPublicKey };
  return keysForDelivery(key, deal, adjudicators.map((r) => ({ recipient: r.address as `0x${string}`, publicKey: r.encryptionPublicKey }))).encryptedKeys;
};
