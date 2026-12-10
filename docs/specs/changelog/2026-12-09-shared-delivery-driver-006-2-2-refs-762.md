## 2026-12-09 — Share the channel delivery cycle (006 §2.2, Refs #762)

[006 §2.2](../006-agent-integration.md#22-delivery-driver-current-for-channel) defines the CLI
driver that sizes, renders, prepares, and settles a reservation. Channel delivery uses the driver
with its existing content limit, confirmation evidence, and delivery outcomes. Strict-cap routes
lease selected event IDs, leaving oversized updates available for other routes. The channel
reports uncertain commit results on stderr.

Selected delivery previews and reservations apply direct-post eligibility before choosing a
delivery. The driver measures standalone reminders before leasing them, including on routes
that truncate singleton events. Reservation requires the measured reminder claim to match the
runtime's current claim, so new high-priority work remains available when it supersedes a reminder.

Idle channel polls refresh session activity. The channel reports unsupported selected previews
on stderr and continues delivering through the legacy reservation protocol. A reminder includes
the pending-work marker if new work settles after its lease and the marker fits.
