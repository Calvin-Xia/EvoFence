import { existsSync, readFileSync } from 'node:fs';

async function loadDshHost() {
  const rootPkg = new URL('../../package.json', import.meta.url);
  const localDist = new URL('../../dist/hosts/dsh/index.js', import.meta.url);
  // A checkout-shaped install prefers its own build so the bundle and the adapter come from one
  // revision. Falling back to the declared dependency keeps a stale or missing dist/ from turning
  // into a path-shaped import error.
  if (existsSync(rootPkg) && existsSync(localDist)
    && JSON.parse(readFileSync(rootPkg, 'utf8')).name === 'evofence') {
    return import(localDist.href);
  }
  return import('evofence/hosts/dsh');
}

const { createDshBinding, DSH_HOST_RANGE, isSupportedDshVersion } = await loadDshHost();

export const name = 'evofence-cordis-runtime';
// `evofenceRuntime` is a required injection, not an optional lookup: Cordis keeps this plugin
// unapplied until a provider publishes the service, so a profile without a provider installs no
// hook, no control tool and no per-session restriction. A provider that loads later simply
// activates the plugin at that point — the activation-order race is the host's to resolve.
export const inject = ['tools', 'agents', 'sessionProjections', 'evofenceRuntime'];

export function apply(ctx) {
  const supplied = typeof ctx?.get === 'function' ? ctx.get('evofenceRuntime') : undefined;
  if (supplied === undefined) {
    // Unreachable through Cordis once `inject` is honored; a direct caller gets an explicit refusal
    // instead of a silently idle binding.
    throw new Error('DSH bundle requires an evofenceRuntime service');
  }
  if (supplied === null || typeof supplied !== 'object') {
    throw new Error('DSH bundle requires a valid DshComposition');
  }
  if (!isSupportedDshVersion(supplied.version)) {
    throw new Error(`DSH bundle requires ${DSH_HOST_RANGE}`);
  }
  return createDshBinding(ctx, supplied);
}
