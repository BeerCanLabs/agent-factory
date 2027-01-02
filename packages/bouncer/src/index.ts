export { PRIVACY_DATA_CATEGORIES } from './approvals.js';
export type { Approval, ApprovalState, ChangeRequest, ChannelAsk, DecisionHold, HeldRequest, PrivacyDataCategory } from './approvals.js';
export { ApprovalStore, CHANNEL_ASK_TTL_MS } from './approvals.js';
export type { ApprovalOutcome, ApprovalRequest, HoldOutcome, HoldRequest, SecretCheckout, SecretCheckoutOutcome } from './wire.js';
export { HELD_BODY_LIMIT, HELD_HEADERS, HELD_STORED_BODY_LIMIT } from './wire.js';
export type { DescribedHold, ParsedHold } from './hold.js';
export { describeHeldRequest, heldCopyOf, heldToolName, parseHoldRequest } from './hold.js';
export type { CanonicalRouteRequest, HoldCheck, HoldDecision, HoldRule, DeclaredAction, SkillActionHoldRule, ToolApprovalCheck, ToolApprovalDecision } from './decisions.js';
export { canonicalizeRouteRequest, checkHold, checkToolApproval, findHeldSkillAction, gatedSecretOf, isDeclaredAction, isGrantedAction, matchSkillActionPath, methodOverrideOf, namesRestliMethod, pathShape, shownHeaders } from './decisions.js';
export type { DerivedRole, Privilege } from './privileges.js';
export { PRIVILEGES, AGENT_SCOPED, SKILL_SCOPED, SKILL_CONTENT_OWNER_READONLY_PRIVILEGES } from './privileges.js';
export type { AuthorizeRequest, AuthorizeResource, AuthorizeResult } from './authorize.js';
export { authorize, requiredRoleForPrivilege } from './authorize.js';
export type {
  AuthenticatedCaller,
  ExternalIdentity,
  IdentityLink,
  IdentityProvider,
  IngressAuthorizeRequest,
  IngressAuthorizeResult,
  LinkAgentMembershipResult,
  PrincipalNameMatch,
  PrincipalNameResolution,
} from './identity.js';
export {
  IdentityLinkStore,
  PRINCIPAL_ACTOR,
  PROVIDERS,
  TEAM_MEMBER_AGENT_ROLE,
  canonicalExternalId,
  authorizeIngress,
  callerAgentRoles,
  directCaller,
  explicitOwnerMatches,
  isProvider,
  linkRolesForAgent,
  matchPrincipalsByDisplayName,
  normalizeActorToPrincipal,
  normalizeGroupMembersToPrincipals,
  normalizeIdentityLink,
  normalizeLegacyActor,
  normalizeOwnersToPrincipals,
  parseActor,
  resolveLinkAgentMembership,
  sanitizeAgentRoles,
} from './identity.js';
export type {
  AwsCliRunner,
  CreatePrincipalInput,
  GcsDocBackendOptions,
  IdpBinding,
  PreferredDm,
  PrincipalRecord,
  PrincipalsDoc,
  RecordSignInInput,
  RecordSignInResult,
  VersionedDocBackend,
  VersionedLoadState,
  VersionedSnapshot,
} from './principals.js';
export {
  DuplicatePrincipalEmailError,
  DuplicatePrincipalIdError,
  EMAIL_DOMAIN_BODY,
  FileDocBackend,
  GcsDocBackend,
  MemoryDocBackend,
  PRINCIPAL_ID,
  PrincipalStore,
  PrincipalStoreUnavailableError,
  S3CliDocBackend,
  SERVICE_PRINCIPAL_ID,
  deriveSlugFromEmail,
  docBackendFromUri,
  isDamagedDocument,
  isValidUserPrincipalId,
  normalizeDomain,
  normalizeEmail,
  snapshotSha256,
} from './principals.js';
export type {
  AgentBuiltInRole,
  CreateGrantInput,
  EffectiveGrant,
  EffectiveGrantQuery,
  EvaluateEffectiveGrantsResult,
  FleetGrantRole,
  FleetHumanRole,
  FleetServiceRole,
  GrantErrorCode,
  GrantRecord,
  GrantScope,
  GrantState,
  GrantStoreOptions,
  GrantSubjectKind,
  GrantsDoc,
  KnownGroupsCheck,
  MaterializeSignInInput,
  MaterializeSignInResult,
  ResolveOwnershipTransferInput,
  RevokeGrantOptions,
  SkillGrantRole,
  StartOwnershipTransferInput,
  UpdateGrantInput,
} from './grants.js';
export {
  AGENT_BUILTIN_ROLES,
  DEFAULT_TRANSFER_TTL_MS,
  DOMAIN_SUBJECT,
  FLEET_HUMAN_ROLES,
  FLEET_SERVICE_ROLES,
  GRANT_STATES,
  GRANT_SUBJECT,
  AGENT_PRINCIPAL_ID,
  GROUP_SUBJECT,
  GrantStore,
  GrantStoreError,
  GrantStoreUnavailableError,
  SKILL_GRANT_ROLES,
  normalizeGrantScope,
  normalizeGroupSubjectId,
  parseGrantSubject,
  parseIsoTimestamp,
} from './grants.js';

export { ApiKeyStore, ApiKeyStoreError, BREAK_GLASS_OWNER, publicKeyView, type ApiKeyRecord, type ApiKeysDoc } from './keys.js';

export type {
  DeliveredCaller,
  SpeakAsDoc,
  SpeakAsGrant,
  SpeakAsMember,
  SpeakAsMode,
  SpeakAsRelationship,
  SpeakAsVerifyErr,
  SpeakAsVerifyInput,
  SpeakAsVerifyResult,
} from './speak-as.js';
export {
  SpeakAsGrantStore,
  SpeakAsStoreError,
  deliveredCaller,
  privilegesForSpeakAsRelationship,
  isGrantActive,
  memberAllowsAgent,
  normalizeClient,
  normalizeRelationship,
  normalizeMember,
  normalizeUserPrincipal,
  resolveSpeaker,
  verifySpeakAs,
  verifySpeakAsRequest,
} from './speak-as.js';
export { buzzNpub, looksLikeNsec, normalizeBuzzPubkey } from './buzz-id.js';
