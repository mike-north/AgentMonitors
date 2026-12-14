// Included by the CLI's tsc check against core's generated declarations.
import {
  resolveMonitorCadence,
  type MonitorCadence,
  type MonitorFrontmatter,
} from '@agentmonitors/core';

declare const frontmatters: MonitorFrontmatter[];
frontmatters.map(resolveMonitorCadence) satisfies MonitorCadence[];
