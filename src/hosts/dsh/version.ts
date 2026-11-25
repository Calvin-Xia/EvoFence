/** First SDK version exposing the Cordis bundle's guarded batch tool interface. */
export const DSH_HOST_VERSION = '0.2.2-rc.5';
export const DSH_HOST_RANGE = `>=${DSH_HOST_VERSION}`;

/** Match the DSH loader's inclusive lower bound, including later prereleases. */
export function isSupportedDshVersion(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 256) return false;
  const version = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(value.trim());
  if (version === null) return false;
  const core = version.slice(1, 4).map(Number);
  if (!core.every(Number.isSafeInteger)) return false;
  const prerelease = version[4]?.split('.');
  if (prerelease?.some(id => /^0\d+$/.test(id))) return false;
  const [major, minor, patch] = core;
  if (major !== 0) return major > 0;
  if (minor !== 2) return minor > 2;
  if (patch !== 2) return patch > 2;
  if (prerelease === undefined) return true;
  const [stage, ordinal] = prerelease;
  if (stage !== 'rc') return stage > 'rc';
  if (ordinal === undefined) return false;
  return !/^\d+$/.test(ordinal) || Number(ordinal) >= 5;
}
