export type {
  MonitorFrontmatter,
  NotifyConfig,
  BaselineStrategy,
} from './monitor-schema.js';

export interface MonitorDefinition {
  /** Monitor id — the folder name for `<id>/MONITOR.md`, or the filename stem for a flat `<id>.md`. */
  id: string;
  /** Human-readable display name; the frontmatter `name`, or the `id` when `name` is omitted. */
  displayName: string;
  /** Parsed and validated frontmatter */
  frontmatter: import('./monitor-schema.js').MonitorFrontmatter;
  /** Markdown body — handling instructions for the agent */
  instructions: string;
  /** Absolute path to the MONITOR.md file */
  filePath: string;
  /** Top-level frontmatter keys that are not part of the schema (001 §3). */
  unknownKeys?: string[];
}

export type Urgency = 'low' | 'normal' | 'high';
export type NotifyStrategy = 'debounce' | 'throttle' | 'rollup';
