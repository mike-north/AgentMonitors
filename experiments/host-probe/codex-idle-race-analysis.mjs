/** Reduce the redacted race receipts to per-arm observations without inferring server enqueue order. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { URL, pathToFileURL } from 'node:url';

/** A sighting belongs to the attributed turn only when both its marker and item role match. */
const hasMarker = (entry, marker, role) =>
  entry.sightings?.some((item) => item.marker === marker && item.role === role);

/** A reply-before-send barrier or ordered raw inputs disambiguate the origin of a shared turn. */
function wakeRouting(trace, user, delivery, userSend, deliverySend, rawInputs) {
  if (!user?.turnId || !delivery?.turnId) return 'turn ID missing';
  if (user.turnId !== delivery.turnId) return 'separate turns';
  if (user.seq < deliverySend?.seq) return 'user-first shared turn';
  if (delivery.seq < userSend?.seq) return 'delivery-first shared turn';

  const started = trace.find(
    (entry) =>
      entry.client === 'user' &&
      entry.method === 'turn/started' &&
      entry.turnId === user.turnId,
  );
  const initialUser = rawInputs.find(
    (entry) => entry.turnId === user.turnId && hasMarker(entry, 'user', 'user'),
  );
  const initialDelivery = rawInputs.find(
    (entry) =>
      entry.turnId === user.turnId && hasMarker(entry, 'delivery', 'user'),
  );
  if (
    !started ||
    !initialUser ||
    !initialDelivery ||
    initialUser.seq === initialDelivery.seq
  )
    return 'shared turn, origin unknown';
  return initialUser.seq < initialDelivery.seq
    ? 'user-first shared turn'
    : 'delivery-first shared turn';
}

/**
 * Classify independent observations so successful RPCs cannot substitute for turn attribution.
 * @internal
 */
export function classifyTrial({ method, trace }) {
  const entries = [...trace].sort((a, b) => a.seq - b.seq);
  const rpc = (label, event) =>
    entries.find((entry) => entry.label === label && entry.event === event);
  const user = rpc('user', 'reply');
  const delivery = rpc('delivery', 'reply');
  const deliverySend = rpc('delivery', 'send');
  const followUpId = rpc('follow-up', 'reply')?.turnId;
  const acceptance =
    delivery?.outcome === 'error'
      ? `error ${delivery.code}`
      : (delivery?.outcome ?? 'no reply');
  const activeEvent = entries.find(
    (entry) =>
      entry.client === 'delivery' &&
      entry.method === 'thread/status/changed' &&
      entry.status === 'active',
  );
  let active = 'unobserved';
  if (deliverySend && activeEvent) {
    if (activeEvent.seq < deliverySend.seq) active = 'before send';
    else if (!delivery) active = 'after send, no reply';
    else if (activeEvent.seq < delivery.seq) active = 'send → reply';
    else active = 'after reply';
  }

  const notifications = entries.filter(
    (entry) => entry.client === 'user' && entry.event === 'notification',
  );
  const rawInputs = notifications.filter(
    (entry) => entry.method === 'rawResponseItem/completed',
  );
  const deliveryInputs = rawInputs.filter((entry) =>
    hasMarker(entry, 'delivery', 'user'),
  );
  const userTurnId = user?.turnId;
  const userTurn = method === 'turn/start' ? 'user reply ID' : 'user turn';
  // Missing IDs leave an observed marker unattributed unless another receipt confirms a match.
  const onUserTurn = (entry) => userTurnId && entry.turnId === userTurnId;
  const attributionUnknown = (sightings) =>
    !userTurnId || sightings.some((entry) => !entry.turnId);
  let raw = 'unobserved';
  if (deliveryInputs.length) {
    if (deliveryInputs.some(onUserTurn)) raw = userTurn;
    else if (attributionUnknown(deliveryInputs)) raw = 'unknown';
    else raw = 'other ID';
  }
  const echoes = notifications.filter((entry) =>
    hasMarker(entry, 'delivery', 'assistant'),
  );
  let echo = 'unobserved';
  if (echoes.length) {
    if (echoes.some(onUserTurn)) echo = userTurn;
    else if (attributionUnknown(echoes)) echo = 'unknown';
    else if (echoes.every((entry) => entry.turnId === followUpId))
      echo = 'follow-up only';
    else echo = 'other ID';
  }

  return {
    acceptance,
    wake:
      method === 'turn/start'
        ? wakeRouting(
            notifications,
            user,
            delivery,
            rpc('user', 'send'),
            deliverySend,
            rawInputs,
          )
        : '—',
    raw,
    echo,
    active,
  };
}

/**
 * Print one Markdown row per arm, with counts for every distinct observed outcome.
 * @internal
 */
export function armTable(trials) {
  const arms = Map.groupBy(
    trials,
    ({ method, schedule }) => `${method} | ${schedule}`,
  );
  const rows = [
    '| Method | Arm | Trials | Delivery reply | Wake routing | Raw delivery input | Delivery echo | Active seen by delivery |',
    '| --- | --- | ---: | --- | --- | --- | --- | --- |',
  ];
  for (const [arm, group] of arms) {
    const classifications = group.map(classifyTrial);
    const counts = (field) =>
      [...Map.groupBy(classifications, (entry) => entry[field])]
        .map(([value, matching]) =>
          value === '—' ? value : `${value} (${matching.length})`,
        )
        .join(', ');
    rows.push(
      `| ${arm} | ${group.length} | ${['acceptance', 'wake', 'raw', 'echo', 'active'].map(counts).join(' | ')} |`,
    );
  }
  return rows.join('\n');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const input =
    process.argv[2] ??
    new URL('./results/codex-idle-race-0.172.0.json', import.meta.url);
  process.stdout.write(
    `${armTable(JSON.parse(readFileSync(input, 'utf8')).trials)}\n`,
  );
}
