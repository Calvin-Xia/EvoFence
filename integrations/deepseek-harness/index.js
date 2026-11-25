import { existsSync, readFileSync } from 'node:fs';

async function loadDshHost() {
  try {
    return await import('evofence/hosts/dsh');
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    const localDist = new URL('../../dist/hosts/dsh/index.js', import.meta.url);
    const rootPkg = new URL('../../package.json', import.meta.url);
    if (existsSync(localDist) && existsSync(rootPkg)) {
      const pkg = JSON.parse(readFileSync(rootPkg, 'utf8'));
      if (pkg.name === 'evofence') return await import(localDist.href);
    }
    throw error;
  }
}

const { createDshBinding, createDefaultDshComposition } = await loadDshHost();

export const name = 'evofence-cordis-runtime';
export const inject = ['tools', 'agents', 'sessionProjections'];

function readOptionalRuntime(ctx) {
  if (ctx === null || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') return ctx.get('evofenceRuntime');
  if ('evofenceRuntime' in ctx) return ctx.evofenceRuntime;
  return undefined;
}

export function apply(ctx) {
  const supplied = readOptionalRuntime(ctx);
  const composition = supplied === undefined ? createDefaultDshComposition() : supplied;
  return createDshBinding(ctx, composition);
}
