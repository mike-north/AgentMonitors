# Codex 0.172.0 hook captures

Each `<Event>.stdin.json` is the captured stdin byte stream, with exactly two
substitutions: the captured workspace path wherever it occurs is replaced by
`__CODEX_CAPTURE_WORKSPACE__`, and the home-directory prefix in
`transcript_path` is replaced by `__CODEX_CAPTURE_HOME__`. No other bytes are
changed. Replay replaces those tokens with JSON-escaped paths in an owned test
directory before sending the resulting bytes to the built CLI.
