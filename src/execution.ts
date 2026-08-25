/**
 * execution.ts
 * Paper execution only.
 *
 * This module simulates a fill in memory and returns a PaperOrder object.
 * It does not import any HTTP client, does not read any credential, and
 * contains no broker endpoint. There is no live-trading code path to enable.
 *
 * A future real-broker adapter would be a NEW module implementing the same
 * interface; it deliberately does not exist yet.
 */

import { Signal, RiskDecision, PaperOrder } from './types';
import { roundQty } from './risk';

/** In-memory position book. Discarded when the process exits — v1 has no memory. */
export class PaperBroker {
  private position = 0;
  private seq = 0;
  private readonly fills: PaperOrder[] = [];

  getPosition(): number {
    return this.position;
  }

  /** Bracket exits are filled by the simulator, not by a strategy signal. */
  forceClose(delta: number): void {
    this.position = roundQty(this.position + delta);
  }

  getFills(): readonly PaperOrder[] {
    return this.fills;
  }

  /**
   * Simulate a fill at the close of the signalling candle.
   * Caller must have obtained an approved RiskDecision first.
   */
  simulate(signal: Signal, decision: RiskDecision): PaperOrder {
    if (!decision.approved) {
      throw new Error('execution.simulate called with a rejected risk decision — refusing.');
    }
    if (signal.action === 'HOLD') {
      throw new Error('execution.simulate called with a HOLD signal — refusing.');
    }

    const delta = signal.action === 'BUY' ? decision.quantity : -decision.quantity;
    this.position = roundQty(this.position + delta);
    this.seq += 1;

    const order: PaperOrder = {
      id: `PAPER-${String(this.seq).padStart(5, '0')}`,
      symbol: signal.symbol,
      side: signal.action,
      quantity: decision.quantity,
      price: signal.price,
      timestamp: signal.candleCloseTime,
      positionAfter: this.position,
      reason: `${signal.reason} ${decision.reason}`,
    };

    this.fills.push(order);
    return order;
  }
}
