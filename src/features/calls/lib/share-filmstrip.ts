export interface FilmstripItem<Key extends string = string> {
  key: Key;
  pinned: boolean;
}

export interface FilmstripPlan<Key extends string = string> {
  visible: Key[];
  hidden: Key[];
}

export type SpeakingRecency = Readonly<Record<string, number>>;

export interface FilmstripMeasure {
  length: number;
  tile: number;
  gap: number;
  reserved?: readonly number[];
}

export function noteSpeakers(recency: SpeakingRecency, speakers: readonly string[]): SpeakingRecency {
  if (speakers.length === 0) {
    return recency;
  }
  const stamp = Object.values(recency).reduce((latest, value) => Math.max(latest, value), 0) + 1;
  const next: Record<string, number> = { ...recency };
  for (const key of speakers) {
    next[key] = stamp;
  }
  return next;
}

function arrangeInPlace<Key extends string>(items: readonly FilmstripItem<Key>[], shown: ReadonlySet<Key>, previous: readonly Key[]): Key[] {
  const kept = new Set(previous);
  const incoming = items.filter((item) => shown.has(item.key) && !kept.has(item.key)).map((item) => item.key);
  const arranged: Key[] = [];
  for (const key of previous) {
    if (shown.has(key)) {
      arranged.push(key);
      continue;
    }
    const replacement = incoming.shift();
    if (replacement !== undefined) {
      arranged.push(replacement);
    }
  }
  return [...arranged, ...incoming];
}

export function planFilmstrip<Key extends string>(items: readonly FilmstripItem<Key>[], capacity: number, recency: SpeakingRecency, previous: readonly Key[] = []): FilmstripPlan<Key> {
  if (items.length <= capacity) {
    return { visible: items.map((item) => item.key), hidden: [] };
  }
  const pinned = items.filter((item) => item.pinned);
  const ranked = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => !item.pinned)
    .sort((a, b) => (recency[b.item.key] ?? 0) - (recency[a.item.key] ?? 0) || a.index - b.index);
  const reserved = Math.max(0, Math.floor(capacity) - 1 - pinned.length);
  const slots = ranked.length - reserved === 1 ? ranked.length : reserved;
  const shown = new Set<Key>([...pinned.map((item) => item.key), ...ranked.slice(0, slots).map(({ item }) => item.key)]);
  return {
    visible: arrangeInPlace(items, shown, previous),
    hidden: items.filter((item) => !shown.has(item.key)).map((item) => item.key),
  };
}

export function filmstripCapacity({ length, tile, gap, reserved = [] }: FilmstripMeasure): number | null {
  if (length <= 0 || tile <= 0) {
    return null;
  }
  const free = reserved.reduce((rest, size) => rest - size - gap, length);
  return Math.max(1, Math.floor((free + gap) / (tile + gap)));
}
