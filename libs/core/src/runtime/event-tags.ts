// The original event writer serialized string arrays (including explicit
// empty arrays). Rows with omitted tags used SQLite's JSON `[]` default.
/** Decode only persisted string arrays. @internal */
export function readEventTags(raw: string): string[] | undefined {
  let tags: unknown;
  try {
    tags = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (Array.isArray(tags) && tags.every((tag) => typeof tag === 'string')) {
    return tags;
  }
}

/** Identify the damaged event without including the persisted cell. @internal */
export function eventTagsError(eventId: string): string {
  return `Invalid tags for event ${JSON.stringify(eventId)}: expected a JSON array of strings.`;
}
