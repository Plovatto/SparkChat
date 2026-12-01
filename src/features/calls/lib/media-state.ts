export interface CallMediaState {
  muted: boolean;
  camera: boolean;
}

export interface GroupMediaState extends CallMediaState {
  screen: boolean;
}

export function readMediaState(value: unknown): CallMediaState | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const { muted, camera } = value as Record<string, unknown>;
  return typeof muted === 'boolean' && typeof camera === 'boolean' ? { muted, camera } : null;
}

export function readGroupMediaState(value: unknown): GroupMediaState | null {
  const state = readMediaState(value);
  return state ? { ...state, screen: (value as Record<string, unknown>).screen === true } : null;
}
