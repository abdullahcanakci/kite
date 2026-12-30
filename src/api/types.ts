/**
 * Request and response bodies of the panel's HTTP API (`/api`). The panel imports these instead of
 * declaring its own. Service inputs take `unknown` fields because they validate everything; the
 * request types here say what the API expects and are assignable to them.
 */
import type { Permission } from "../auth/actor";
import type { AgentKind, AgentView, AgentWithKey } from "../services/agents";
import type { ConnectDecision, ConnectRequestView } from "../services/connect";
import type { BouncedAddress } from "../services/delivery";
import type { DeleteMessagesResult } from "../services/deletion";
import type { DnsCheckResult } from "../services/dns";
import type { ImageSender } from "../services/images";
import type { AuthorKind, MessageCounts, MessageDetail, MessageDirection, MessagePage } from "../services/messages";
import type { OutboundResult } from "../services/outbound";
import type { Address, Project, ProjectDetail } from "../services/projects";
import type { PushEventKind, PushStatus, PushSubscriptionView, PushTestResult } from "../services/push";
import type { ProjectSetup, SetupAvailability, SetupRunResult, SetupStepKey, Zone } from "../services/setup";
import type { RenderedTemplate, Template } from "../services/templates";

export type { AgentGrantView, AgentKind, AgentView, AgentWithKey, OAuthClientView, PermissionFlags } from "../services/agents";
export type { ConnectDecision, ConnectRequestView } from "../services/connect";
export type { Permission } from "../auth/actor";
export type { BouncedAddress } from "../services/delivery";
export type { DeleteOutcome } from "../services/deletion";
export type { DnsCheck, DnsCheckResult, DnsCheckStatus, DnsRecordType } from "../services/dns";
export type { ImageSender, InlinePartInfo } from "../services/images";
export type {
  AttachmentInfo,
  AuthorKind,
  DeliveryEventView,
  MessageBody,
  MessageDetail,
  MessageDirection,
  MessagePage,
  MessageStatus,
  MessageSummary,
} from "../services/messages";
export type { OutboundResult } from "../services/outbound";
export type { Address, Project, ProjectDetail, ProjectStatus } from "../services/projects";
export type { PushEventKind, PushPayload, PushStatus, PushSubscriptionView, PushTestResult } from "../services/push";
export type { ProjectSetup, SetupAvailability, SetupStatus, SetupStep, SetupStepKey, Zone } from "../services/setup";
export type { RenderedTemplate, Template } from "../services/templates";

// ---- Errors

/** Every error response. `details` is present for some codes, e.g. `missing_variables`. */
export interface ApiError {
  error: { code: string; message: string; details?: unknown };
}

// ---- Me

export interface MeResponse {
  email: string;
}

// ---- Counts

/** GET /api/counts: numbers for the panel's navigation. `drafts_pending`: status 'draft' written by agents, all projects. */
export type CountsResponse = MessageCounts;

// ---- Projects and addresses

export interface CreateProjectRequest {
  name?: string;
  domain: string;
  color?: string;
  zone_id?: string | null;
}
/** Statuses are not here: only the DNS check sets them, and a PATCH that names one is refused. */
export interface UpdateProjectRequest {
  name?: string;
  color?: string;
  /** True: no push notifications for this project's mail, drafts or bounces. */
  notifications_muted?: boolean;
}
export interface ProjectListResponse {
  projects: Project[];
}
export interface ProjectResponse {
  project: Project;
}
export interface ProjectDetailResponse {
  project: ProjectDetail;
}
/**
 * POST /api/projects/:id/dns-check (no body): looks the project's records up in public DNS. `project`
 * carries the stored statuses after the check; `dns` is this check's own result.
 */
export interface DnsCheckResponse {
  project: ProjectDetail;
  dns: DnsCheckResult;
}

export interface CreateAddressRequest {
  /** Lower case; "*" is the catch-all. */
  local_part: string;
  can_send?: boolean;
  copy_to?: string | null;
  /**
   * With setup automation, a catch-all ("*") points the domain's catch-all rule at Kite and takes all
   * mail for the domain; it is refused (400 `confirm_catch_all`) unless this is true.
   */
  confirm_catch_all?: boolean;
}
export interface UpdateAddressRequest {
  can_send?: boolean;
  copy_to?: string | null;
  /** As for create: lets a retried catch-all rule be set. */
  confirm_catch_all?: boolean;
}
export interface AddressResponse {
  address: Address;
}

// ---- Cloudflare setup (owner only)

/** GET /api/setup: whether setup automation is configured; `missing` names variables, never values. */
export type SetupAvailabilityResponse = SetupAvailability;
/** GET /api/zones: the account's zones for the domain picker; `available: false` and no zones without a token. */
export interface ZoneListResponse {
  available: boolean;
  zones: Zone[];
}
/** GET /api/projects/:id/setup: the stored result of the last run. Makes no request to Cloudflare. */
export interface ProjectSetupResponse {
  setup: ProjectSetup;
}
/** POST /api/projects/:id/setup. */
export interface RunSetupRequest {
  /** Default: every step. */
  steps?: SetupStepKey[];
  /** Lets Kite point the domain's catch-all rule at Kite when the project has a "*" address. */
  confirm_catch_all?: boolean;
}
/** `setup.steps` are this run's steps; `dns` is the DNS check that ran afterwards (null when the zone was not found). */
export type RunSetupResponse = SetupRunResult;

// ---- Templates

export interface CreateTemplateRequest {
  name: string;
  subject: string;
  html?: string;
  text?: string;
  default_sender?: string | null;
  samples?: Record<string, string>;
}
export type UpdateTemplateRequest = Partial<CreateTemplateRequest>;
export interface TemplateListResponse {
  templates: Template[];
}
export interface TemplateResponse {
  template: Template;
}
export interface RenderTemplateRequest {
  variables?: Record<string, string | number | boolean>;
  /** Fill variables not given from the template's samples. */
  use_samples?: boolean;
}
/**
 * POST /api/templates/preview: renders content that has not been saved, validated as a saved template
 * would be; nothing is stored. Answers `RenderTemplateResponse`.
 */
export interface TemplatePreviewRequest {
  project_id: string;
  subject: string;
  html?: string;
  text?: string;
  samples?: Record<string, string>;
  variables?: Record<string, string>;
  /** Fill variables not given from `samples`. */
  use_samples?: boolean;
}
export interface RenderTemplateResponse {
  rendered: RenderedTemplate;
}
/** POST /api/templates/preview answers the same envelope as the render route. */
export type TemplatePreviewResponse = RenderTemplateResponse;

// ---- Messages

/** Query string of GET /api/messages. `status` is a comma-separated list. */
export interface MessageListQuery {
  project_id?: string;
  direction?: MessageDirection;
  status?: string;
  author_kind?: AuthorKind;
  thread_id?: string;
  q?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}
export type MessageListResponse = MessagePage;
export interface MessageResponse {
  message: MessageDetail;
}

/** Content: either a template with variables, or subject with text and/or html. */
export interface ComposeFields {
  from?: string;
  to: string[] | string;
  subject?: string;
  text?: string;
  html?: string;
  template_id?: string;
  template_name?: string;
  variables?: Record<string, string | number | boolean>;
  /** Kite id of the message this answers. */
  in_reply_to?: string;
}
export interface ComposeRequest extends ComposeFields {
  mode: "send" | "draft";
  project_id: string;
}
/** Editing a draft. See `updateDraft`: content fields replace the draft's content as a group. */
export type UpdateDraftRequest = Partial<ComposeFields>;
export interface ApproveRequest {
  /** The `version` of the draft the owner looked at. */
  version: string;
}
export interface ResolveRequest {
  outcome: "sent" | "failed";
}

/** Draft create, edit and discard. */
export type DraftResponse = OutboundResult;

/**
 * Anything that sends (compose with mode "send", approve, retry). HTTP 200 with `sent: true` when
 * Cloudflare accepted it; HTTP 502 with `sent: false` and `error` when it did not.
 */
export interface SendResponse extends OutboundResult {
  sent: boolean;
  error?: ApiError["error"];
}

/** Resolving a stuck message. */
export type ResolveResponse = OutboundResult;

/** POST /api/messages/delete: deletes for good. At most 100 ids. */
export interface DeleteMessagesRequest {
  ids: string[];
}
/** HTTP 200 whenever `ids` was valid: read `results` for what was refused. */
export type DeleteMessagesResponse = DeleteMessagesResult;

// ---- Agents

export interface AgentGrantRequest {
  project_id: string;
  /** Missing permissions are false. */
  permissions?: Partial<Record<Permission, boolean>>;
  sender_address_ids?: string[];
}
export interface CreateAgentRequest {
  name: string;
  kind?: AgentKind;
  grants?: AgentGrantRequest[];
}
export interface UpdateAgentRequest {
  name?: string;
  /** Replaces all of the agent's grants. */
  grants?: AgentGrantRequest[];
}
export interface AgentListResponse {
  agents: AgentView[];
}
export interface AgentResponse {
  agent: AgentView;
}
/** Create and rotate only: the one time the key is shown. */
export type AgentKeyResponse = AgentWithKey;

// ---- Connecting an app (OAuth approval)

/** POST /api/oauth/authorize: the query string the browser arrived at /oauth/authorize with. */
export interface BeginConnectRequest {
  query: string;
}
export type BeginConnectResponse = ConnectRequestView;
export interface ApproveConnectRequest {
  handle: string;
  name: string;
  grants: AgentGrantRequest[];
}
export interface DenyConnectRequest {
  handle: string;
}
/** Approve and deny: where the browser goes next. */
export type ConnectDecisionResponse = ConnectDecision;

// ---- Images in messages (owner only; no MCP tool)
//
// GET /api/messages/:id/inline/:cid and GET /api/messages/:id/remote-image?url= answer with image
// bytes (png, jpeg, gif or webp), not JSON; errors are the usual ApiError.

/** GET /api/projects/:id/image-senders: senders whose remote images load without asking. */
export interface ImageSenderListResponse {
  senders: ImageSender[];
}
export interface AddImageSenderRequest {
  address: string;
}
/** POST /api/projects/:id/image-senders. */
export interface ImageSenderResponse {
  sender: ImageSender;
}

// ---- Bounces

export interface BouncedListResponse {
  bounced: BouncedAddress[];
}

// ---- Push notifications (owner only; no MCP tool)

/** GET /api/push. `public_key` (VAPID, base64url) only when `available`; `missing` names settings, never values. */
export type PushStatusResponse = PushStatus;

/** POST /api/push/subscriptions: the browser's `PushSubscription.toJSON()` plus this device's settings. */
export interface SubscribePushRequest {
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  /** The endpoint this subscription replaces, after `pushsubscriptionchange`; that device keeps its settings. */
  old_endpoint?: string;
  label?: string;
  events?: Partial<Record<PushEventKind, boolean>>;
  hide_details?: boolean;
}

/** PATCH /api/push/subscriptions/:id. Omitted fields keep their value. */
export interface UpdatePushSubscriptionRequest {
  label?: string;
  events?: Partial<Record<PushEventKind, boolean>>;
  hide_details?: boolean;
}

export interface PushSubscriptionResponse {
  subscription: PushSubscriptionView;
}

/** POST /api/push/subscriptions/:id/test: what the push service answered. `removed`: it said the device is gone. */
export type PushTestResponse = PushTestResult;
