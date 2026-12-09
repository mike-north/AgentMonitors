/**
 * Track observed channel evidence on the daemon's elapsed-time clock so a
 * wall-clock correction cannot shorten or renew an unchanged lease.
 */
import {
  CHANNEL_REAP_STALE_GRACE_MS,
  channelReapProtectionUntil,
  type TransportHeartbeat,
} from './transport-heartbeat.js';

/**
 * Holds the last successful scan's observations. A new set of matching
 * records supersedes the previous deadline. An empty scan ends attachment
 * immediately and leaves the last bounded grace deadline in force.
 * @internal
 */
export class ChannelReapLease {
  private observations = new Map<string, number>();
  /** The earliest elapsed time at which recent channel evidence permits reaping. */
  protectedUntil = -Infinity;

  /**
   * Apply a successful scan of matching channel records and return whether
   * any still counts as activity. Both elapsed times use the same clock as
   * the idle interval.
   */
  observe(
    records: readonly TransportHeartbeat[],
    wallTime: Date,
    elapsedTime: number,
  ): boolean {
    if (records.length === 0) {
      return false;
    }

    const observations = new Map<string, number>();
    let protectedUntil = -Infinity;
    for (const record of records) {
      // Only a changed lease may receive a new observation time. Delivery
      // metadata can change independently of the liveness signal.
      const key = JSON.stringify([
        record.hostSessionId,
        record.pid,
        record.startedAt,
        record.updatedAt,
        record.ttlMs,
        record.workspacePath,
        record.socketPath,
      ]);
      let deadline = this.observations.get(key);
      if (deadline === undefined) {
        const wallDeadline = channelReapProtectionUntil(record, wallTime);
        deadline =
          wallDeadline === undefined
            ? -Infinity
            : elapsedTime + (wallDeadline - wallTime.getTime());
      }
      observations.set(key, deadline);
      protectedUntil = Math.max(protectedUntil, deadline);
    }
    this.observations = observations;
    this.protectedUntil = protectedUntil;
    return elapsedTime <= protectedUntil - CHANNEL_REAP_STALE_GRACE_MS;
  }
}
