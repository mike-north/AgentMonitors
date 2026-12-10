/**
 * Track observed channel evidence on the daemon's elapsed-time clock so a
 * wall-clock correction cannot shorten or renew an unchanged lease.
 */
import {
  CHANNEL_REAP_STALE_GRACE_MS,
  channelReapProtectionUntil,
  channelWriterIsGone,
  heartbeatLeaseTtlMs,
  type ReadTransportHeartbeatsResult,
} from './transport-heartbeat.js';

/**
 * Tracks each matching writer's last observed refresh. Attachment ends when
 * the records disappear, while any already granted grace runs to its deadline.
 * @internal
 */
export class ChannelReapLease {
  private observations = new Map<string, { write: string; deadline: number }>();
  /** The earliest elapsed time at which recent channel evidence permits reaping. */
  protectedUntil = -Infinity;

  /**
   * Apply a successful scan of matching channel records and return whether
   * any still counts as activity. Both elapsed times use the same clock as
   * the idle interval.
   */
  observe(
    records: ReadTransportHeartbeatsResult['records'],
    wallTime: Date,
    elapsedTime: number,
  ): boolean {
    if (records.length === 0) {
      return false;
    }

    const observations = new Map<string, { write: string; deadline: number }>();
    let attachedUntil = -Infinity;
    for (const record of records) {
      if (!Number.isFinite(Date.parse(record.updatedAt))) continue;
      const key = JSON.stringify([
        record.registryWrite?.name,
        record.hostSessionId,
        record.pid,
        record.startedAt,
        record.workspacePath,
        record.socketPath,
      ]);
      const write = JSON.stringify([
        record.registryWrite?.identity,
        record.updatedAt,
        record.ttlMs,
      ]);
      const previous = this.observations.get(key);
      let deadline = previous?.deadline ?? -Infinity;
      if (previous?.write !== write) {
        let remaining =
          heartbeatLeaseTtlMs(record) + CHANNEL_REAP_STALE_GRACE_MS;
        // Wall timestamps can date a leftover record from a writer we know
        // has exited. A potentially live writer or a refresh gets the full
        // bounded lease from this observation, regardless of the wall clock.
        if (previous === undefined && channelWriterIsGone(record.pid)) {
          remaining =
            (channelReapProtectionUntil(record, wallTime) ?? -Infinity) -
            wallTime.getTime();
        }
        deadline = elapsedTime + remaining;
      }
      observations.set(key, { write, deadline });
      this.protectedUntil = Math.max(this.protectedUntil, deadline);
      attachedUntil = Math.max(
        attachedUntil,
        deadline - CHANNEL_REAP_STALE_GRACE_MS,
      );
    }
    this.observations = observations;
    return elapsedTime <= attachedUntil;
  }
}
