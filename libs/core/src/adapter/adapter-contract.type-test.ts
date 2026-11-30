/** Compile-time checks for the package's named adapter lifecycle contracts. */
type Assert<T extends true> = T;
type ClaudeMap = typeof import('../index.js').claudeCodeAdapter.hookEventMap;
type CodexMap = typeof import('../index.js').codexAdapter.hookEventMap;
type Lifecycle = import('../index.js').AgentLifecycleEvent;

/** Every declared Claude lifecycle has a hook; other hosts may omit one. */
type _AdapterMapContracts = [
  Assert<ClaudeMap extends Record<Lifecycle, string> ? true : false>,
  Assert<undefined extends CodexMap['turn-idle'] ? true : false>,
];
