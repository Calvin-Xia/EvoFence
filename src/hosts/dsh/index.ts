export { createDshBinding } from './binding.js';
export { createDefaultDshComposition, type DefaultDshCompositionOptions } from './composition.js';
export { DSH_HOST_VERSION, DSH_HOST_RANGE, isSupportedDshVersion } from './version.js';
export { nativeUsage, invocationUsage } from './mapping.js';
export type { DshBinding, DshComposition, DshSession, DshStatus, DshObservation, NativeContext, NativeHelpers, BoardLink } from './types.js';
/** Read-only consumer; no changes to the native session binding. */
export { readKernelView as readSessionReview } from '../../lib/report/kernel-view.js';
