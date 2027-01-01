export { signV4, awsCredentialsFromEnv } from './sigv4.js';
export type { AwsCredentials } from './sigv4.js';
export { checkModel, offeredModels, selectModel, failbackCandidates, modelForWork, MODEL_WORK_KINDS } from './model-policy.js';
export type { ModelCheck, ModelPolicy, ModelSelection, ModelsByWork, ModelWorkKind } from './model-policy.js';
export { busyRetryWaitMs, complete, findModel } from './complete.js';
export type { CallGuard, Completion, EmptyAnswers } from './complete.js';
export { SseMeter, usageFromJson } from './meter.js';
export type { Provider, Usage } from './meter.js';
export {
  bedrockConverse,
  vertexGemini,
  vertexAnthropic,
  anthropicMessages,
  openAiCompatible,
  defaultModelAdapters,
  BUILTIN_PROVIDER_SECRETS,
  BUILTIN_PROVIDER_HOSTS,
  resolveProviderSecret,
  parseModelCatalog,
  parseChatRequest,
  formatModelDisplayLabel,
  providerDisplayLabel,
  toConverse,
  toOpenAiMessages,
  claudeAcceptsSampling,
  modelCapabilities,
  fromConverse,
  ModelUpstreamError,
  SERVICE_TIERS,
  isServiceTier,
} from './models.js';
export type {
  BedrockConverseOptions,
  VertexOptions,
  ApiKeyAdapterOptions,
  DefaultModelAdaptersOptions,
  CatalogEntry,
  ChatMessage,
  ChatRequest,
  ChatResult,
  ModelAdapter,
  ModelCapabilities,
  ModelCatalog,
  ServiceTier,
} from './models.js';
export {
  discoverVendorModels,
  resolveModelReference,
  fullReferencePrice,
  REFERENCE_MODEL_PRICING,
  BEDROCK_FLEX_REFERENCE_PRICING,
} from './discovery.js';
export type {
  DiscoveredModel,
  ModelPricing,
  ModelReference,
  VendorDiscoveryOptions,
} from './discovery.js';

export {
  subscriptionResponses,
  discoverSubscriptionModels,
  subscriptionHeaders,
  subscriptionInferenceUrl,
  subscriptionImageUrl,
  generateSubscriptionImage,
  toResponsesRequest,
  fromResponses,
  readResponsesStream,
  recogniseSubscriptionError,
  chatgptAccountIdFromJwt,
  SubscriptionLimitError,
  SubscriptionNeedsReconsentError,
} from './responses.js';
export type { ResponsesAdapterOptions, SubscriptionTokenResult, SubscriptionDiscovery, SubscriptionModel, ImageGenerationRequest, ImageGenerationResult } from './responses.js';
export function isSubscriptionEntry(entry: { credentialMode?: string; connection?: string }): entry is { credentialMode: 'subscription'; connection: string } {
  return entry.credentialMode === 'subscription' && typeof entry.connection === 'string' && entry.connection.length > 0;
}

export { extractJson, looksTruncatedJson } from './json.js';
export type { JsonExtraction } from './json.js';
export { applyMaxTokens, catalogCapabilities, CATALOG_CAPABILITY_NAMES, JSON_PROBE_PROMPT, LONG_PROBE_PROMPT } from './capabilities.js';
export type { CatalogCapability, CatalogCapabilityView } from './capabilities.js';
export { asText, toProviderContent, fromAnthropicMessages, openAiMessageContent } from './models.js';
export type { ContentPart, MessageContent } from './models.js';
export { detectCloudProviders, listBedrockModels, listVertexModels, resolveAwsRegion, bedrockAccess, cloudModelSuggestion, CloudListError } from './cloud-models.js';
export type { CloudModel, CloudModelAccess, CloudProviderId, CloudProviderInfo } from './cloud-models.js';
export type { ModelUsage } from './usage.js';
export { addUsage } from './usage.js';
export { badRequestReason } from './upstream.js';
export { EFFORTS, isEffort } from './capabilities.js';
export type { Effort } from './capabilities.js';
