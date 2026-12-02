import type { CollectionRemoteState, RosterRemoteState } from '@depot/core';
import type { InitialLocalState, InitialRemoteState } from './types';

export function sameInitialValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameInitialValue(left[key], right[key]))
  );
}

export function initialRemoteState(
  state: RosterRemoteState | CollectionRemoteState
): InitialRemoteState {
  const { revision } = state;
  if ('deleted' in state) return { kind: 'marker', updatedAt: state.updatedAt, revision };
  return 'roster' in state
    ? { kind: 'document', roster: state.roster, revision }
    : { kind: 'document', collection: state.collection, revision };
}

export function classifyInitialDocument(
  local: InitialLocalState,
  { revision: _revision, ...remote }: InitialRemoteState
): 'base' | 'upload' | 'download' | 'choice' | 'ignore' {
  if (remote.kind === 'absent') return local.kind === 'document' ? 'upload' : 'ignore';
  if (local.kind === 'absent') return remote.kind === 'document' ? 'download' : 'base';
  if (local.kind === 'marker' && remote.kind === 'marker') return 'base';
  return sameInitialValue(local, remote) ? 'base' : 'choice';
}
