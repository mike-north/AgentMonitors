## 2026-11-25 — Reject malformed numeric CLI options (005 §6, §9.2, §16) — Refs #656

Daemon polling/reaping, verification timeout, explain row limits and history row limits now
use strict bounded decimal-integer parsing before state resolution or daemon work. Timer
values stop at 2147483647; row limits stop at 1000. Existing omitted defaults and reaping's
explicit zero are preserved. Rejections use each command's existing error format, including
text-only daemon run errors. Repeated flags reject the first malformed value in argument order
and use the final value when every occurrence is valid. Subprocess coverage checks each
range, diagnostic, output stream, absence of side effects and accepted boundaries.
