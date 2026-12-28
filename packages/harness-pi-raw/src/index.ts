import { createPi } from './pi-harness';

/**
 * Default `pi` harness instance with no overrides — suitable for the common
 * case where Pi's defaults are fine. Equivalent to `createPi()`.
 */
export const pi = createPi();

export { createPi, HARNESS_ID } from './pi-harness';
export type { PiHarnessSettings } from './pi-harness';
export type { PiAuthOptions } from './pi-auth';
export {
  PI_SESSION_USAGE_TOTALS,
  PI_SILENT_TURN_ABORT_REASON,
  PiExtensionError,
  getPiSessionUsageTotals,
  loadPiCodingAgent,
} from './pi-session';
export type {
  PiCredentialStore,
  PiSessionUsageTotals,
  PiResourceLoaderOptions,
  PiSessionSettings,
  PiThinkingLevel,
  PiTransport,
} from './pi-session';
export {
  PI_PROVIDER_REQUEST_DENIED_MESSAGE,
  PiProviderRequestDeniedError,
} from './pi-provider-gate';
export type {
  PiProviderRequestGate,
  PiProviderRequestEvent,
  PiProviderRequestOutcome,
  PiProviderRequestPermit,
  PiProviderResponse,
} from './pi-provider-gate';
export type { PiEngineEvent } from './pi-telemetry';
export type { PiPriorTurns } from './pi-prior-turns';
export { isToolContent, toolContent, TOOL_CONTENT_TYPE } from './tool-content';
export type {
  ToolContent,
  ToolContentImageInput,
  ToolContentImageMediaType,
  ToolContentImagePart,
  ToolContentPart,
  ToolContentPartInput,
  ToolContentTextPart,
} from './tool-content';
export type {
  ExtensionAPI,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
