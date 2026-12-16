import { isStandingDeliverySignature, parseDelivery, readDelivery, type Delivery, type Problem, type Result } from '@holdback/core';

export function deliveryIn(d: unknown): Result<Delivery, Problem> {
  const signature = (d as { signature?: unknown } | null | undefined)?.signature;
  const standing = typeof signature === 'string' && signature.length > 132 && isStandingDeliverySignature(signature as `0x${string}`);
  return (standing ? readDelivery : parseDelivery)(d);
}
