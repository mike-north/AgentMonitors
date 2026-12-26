/**
 * Monitors one tick evaluates at the same time (002 §2.1). It bounds the
 * commands and requests a tick starts together.
 * @internal
 */
export const maxConcurrentEvaluations = 8;
