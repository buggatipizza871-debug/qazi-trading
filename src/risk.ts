/**
 * risk.ts
 * The gate between a signal and a simulated order.
 *
 * Risk approves or rejects. It never places an order and never talks to a
 * data source. Every decision carries a plain-English reason.
 *
 * v1 rules (fixed — nothing here adapts based on past results):
 *   1. HOLD is never an order.
 *   2. Configurable order quantity and configurable max absolute position.
 *   3. SKIP if the resulting absolute position would exceed maxPosition.
 *   4. SKIP if quantity is not a positive finite number.
 *   5. SKIP if quantity on its own already exceeds maxPosition.
 */

import { Signal, RiskDecision, BotConfig } from './types';

export function assess(signal: Signal, currentPosition: number, cfg: BotConfig): RiskDecision {
  const { quantity, maxPosition } = cfg;

  const reject = (reason: string): RiskDecision => ({
    approved: false,
    quantity: 0,
    reason,
    positionBefore: currentPosition,
    positionAfter: currentPosition,
    maxPosition,
  });

  if (signal.action === 'HOLD') {
    return reject('SKIP — the strategy returned HOLD, so there is nothing to size or approve.');
  }

  if (!Number.isFinite(quantity) || quantity <= 0) {
    return reject(
      `SKIP — the configured order quantity (${quantity}) is not a positive number, ` +
      `so no order can be sized.`,
    );
  }

  if (!Number.isFinite(maxPosition) || maxPosition <= 0) {
    return reject(
      `SKIP — the configured max position (${maxPosition}) is not a positive number, ` +
      `so no order can be approved.`,
    );
  }

  if (quantity > maxPosition) {
    return reject(
      `SKIP — the order quantity ${quantity} on its own is larger than the max position ` +
      `${maxPosition}. A single order can never be allowed to breach the cap.`,
    );
  }

  const delta = signal.action === 'BUY' ? quantity : -quantity;
  const positionAfter = roundQty(currentPosition + delta);

  if (Math.abs(positionAfter) > maxPosition + 1e-12) {
    return reject(
      `SKIP — filling this ${signal.action} of ${quantity} would move the position from ` +
      `${currentPosition} to ${positionAfter}, and ${Math.abs(positionAfter)} exceeds the ` +
      `max position of ${maxPosition}.`,
    );
  }

  return {
    approved: true,
    quantity,
    reason:
      `APPROVED — a ${signal.action} of ${quantity} moves the position from ${currentPosition} ` +
      `to ${positionAfter}, which is inside the max position of ${maxPosition}.`,
    positionBefore: currentPosition,
    positionAfter,
    maxPosition,
  };
}

/** Guard against floating-point dust accumulating in the position. */
export function roundQty(q: number): number {
  return Math.round(q * 1e8) / 1e8;
}
