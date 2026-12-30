import type {
  AddressResponse,
  ApproveConnectRequest,
  BeginConnectResponse,
  ConnectDecisionResponse,
  AgentKeyResponse,
  AgentListResponse,
  AgentResponse,
  ApiError,
  BouncedListResponse,
  ComposeRequest,
  CountsResponse,
  CreateAgentRequest,
  CreateAddressRequest,
  CreateProjectRequest,
  CreateTemplateRequest,
  DnsCheckResponse,
  DraftResponse,
  ImageSenderListResponse,
  ImageSenderResponse,
  MeResponse,
  MessageListQuery,
  MessageListResponse,
  MessageResponse,
  ProjectDetailResponse,
  ProjectListResponse,
  ProjectResponse,
  ProjectSetupResponse,
  PushStatusResponse,
  PushSubscriptionResponse,
  PushTestResponse,
  RunSetupRequest,
  SubscribePushRequest,
  UpdatePushSubscriptionRequest,
  RunSetupResponse,
  SetupAvailabilityResponse,
  ZoneListResponse,
  RenderTemplateRequest,
  RenderTemplateResponse,
  ResolveRequest,
  ResolveResponse,
  SendResponse,
  TemplateListResponse,
  TemplatePreviewRequest,
  TemplatePreviewResponse,
  TemplateResponse,
  UpdateAddressRequest,
  UpdateAgentRequest,
  UpdateDraftRequest,
  UpdateProjectRequest,
  UpdateTemplateRequest,
} from "./types";

/** Any failed API call. `status` 0 means the request never got an answer. */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function isApiError(value: unknown): value is ApiError {
  return isObject(value) && isObject(value.error) && typeof value.error.code === "string" && typeof value.error.message === "string";
}

/** The 502 body of a send Cloudflare refused: a result, not a thrown error. */
function isSendResult(value: unknown): value is SendResponse {
  return isObject(value) && value.sent === false && isObject(value.message) && Array.isArray(value.warnings);
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

interface RequestOptions {
  body?: unknown;
  /** For routes that send: a 502 carrying a send result is returned, not thrown. */
  sendRoute?: boolean;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * One request to /api. JSON in and out, same-origin credentials (Access's cookie). Errors become an
 * `ApiRequestError` with the API's code and message.
 */
export async function request<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> {
  const init: RequestInit = { method, credentials: "same-origin", headers: { Accept: "application/json" } };
  if (options.body !== undefined) {
    init.headers = { ...init.headers, "Content-Type": "application/json" };
    init.body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(`/api${path}`, init);
  } catch {
    // Also what an expired Access session looks like: Access answers with a cross-site redirect to
    // its login page, which fetch cannot follow.
    throw new ApiRequestError(0, "network", "Kite could not be reached. Check your connection, or reload the page to sign in again.");
  }

  if (response.status === 204) return undefined as T;
  const body = await readJson(response);
  if (response.ok) return body as T;
  if (options.sendRoute && response.status === 502 && isSendResult(body)) return body as T;
  if (isApiError(body)) throw new ApiRequestError(response.status, body.error.code, body.error.message, body.error.details);
  throw new ApiRequestError(
    response.status,
    "http_error",
    `The server answered ${response.status}${response.statusText ? ` ${response.statusText}` : ""}.`,
  );
}

function query(params: object): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

const enc = encodeURIComponent;

/** Every API call the panel makes. Shapes are the backend's (see src/api/app.ts). */
export const api = {
  me: () => request<MeResponse>("GET", "/me"),

  listProjects: () => request<ProjectListResponse>("GET", "/projects"),
  getProject: (id: string) => request<ProjectDetailResponse>("GET", `/projects/${enc(id)}`),
  createProject: (body: CreateProjectRequest) => request<ProjectResponse>("POST", "/projects", { body }),
  updateProject: (id: string, body: UpdateProjectRequest) => request<ProjectResponse>("PATCH", `/projects/${enc(id)}`, { body }),
  deleteProject: (id: string) => request<void>("DELETE", `/projects/${enc(id)}`),
  checkProjectDns: (id: string) => request<DnsCheckResponse>("POST", `/projects/${enc(id)}/dns-check`),

  setupAvailability: () => request<SetupAvailabilityResponse>("GET", "/setup"),
  listZones: () => request<ZoneListResponse>("GET", "/zones"),
  getProjectSetup: (id: string) => request<ProjectSetupResponse>("GET", `/projects/${enc(id)}/setup`),
  runSetup: (id: string, body: RunSetupRequest = {}) => request<RunSetupResponse>("POST", `/projects/${enc(id)}/setup`, { body }),

  createAddress: (projectId: string, body: CreateAddressRequest) =>
    request<AddressResponse>("POST", `/projects/${enc(projectId)}/addresses`, { body }),
  updateAddress: (id: string, body: UpdateAddressRequest) => request<AddressResponse>("PATCH", `/addresses/${enc(id)}`, { body }),
  deleteAddress: (id: string) => request<void>("DELETE", `/addresses/${enc(id)}`),

  listTemplates: (projectId?: string) => request<TemplateListResponse>("GET", `/templates${query({ project_id: projectId })}`),
  getTemplate: (projectId: string, id: string) => request<TemplateResponse>("GET", `/projects/${enc(projectId)}/templates/${enc(id)}`),
  createTemplate: (projectId: string, body: CreateTemplateRequest) =>
    request<TemplateResponse>("POST", `/projects/${enc(projectId)}/templates`, { body }),
  updateTemplate: (projectId: string, id: string, body: UpdateTemplateRequest) =>
    request<TemplateResponse>("PATCH", `/projects/${enc(projectId)}/templates/${enc(id)}`, { body }),
  deleteTemplate: (projectId: string, id: string) => request<void>("DELETE", `/projects/${enc(projectId)}/templates/${enc(id)}`),
  renderTemplate: (projectId: string, id: string, body: RenderTemplateRequest) =>
    request<RenderTemplateResponse>("POST", `/projects/${enc(projectId)}/templates/${enc(id)}/render`, { body }),

  /** Renders unsaved template content; nothing is stored. */
  previewTemplate: (body: TemplatePreviewRequest) => request<TemplatePreviewResponse>("POST", "/templates/preview", { body }),

  counts: () => request<CountsResponse>("GET", "/counts"),

  listMessages: (filter: MessageListQuery = {}) => request<MessageListResponse>("GET", `/messages${query(filter)}`),
  getMessage: (id: string) => request<MessageResponse>("GET", `/messages/${enc(id)}`),
  /** The .eml download. A plain link: the browser downloads it with Access's cookie. */
  rawMessageUrl: (id: string) => `/api/messages/${enc(id)}/raw`,
  /** An embedded image, by Content-ID (without "cid:" or brackets). Image bytes, not JSON. */
  inlineImagePath: (id: string, cid: string) => `/api/messages/${enc(id)}/inline/${enc(cid)}`,
  /** A remote image of the message, fetched through the Worker; only URLs the message itself uses work. */
  remoteImagePath: (id: string, url: string) => `/api/messages/${enc(id)}/remote-image${query({ url })}`,
  /** `mode: "send"`: resolves with `sent: false` (HTTP 502) when Cloudflare refused it. */
  sendMessage: (body: ComposeRequest & { mode: "send" }) => request<SendResponse>("POST", "/messages", { body, sendRoute: true }),
  createDraft: (body: ComposeRequest & { mode: "draft" }) => request<DraftResponse>("POST", "/messages", { body }),
  updateDraft: (id: string, body: UpdateDraftRequest) => request<DraftResponse>("PATCH", `/messages/${enc(id)}`, { body }),
  /** Sends the draft only if it is still at `version`; 409 `draft_changed` otherwise. */
  approveDraft: (id: string, version: string) =>
    request<SendResponse>("POST", `/messages/${enc(id)}/approve`, { body: { version }, sendRoute: true }),
  deleteMessage: (id: string) => request<void>("DELETE", `/messages/${enc(id)}`),
  discardDraft: (id: string) => request<DraftResponse>("POST", `/messages/${enc(id)}/discard`),
  retryMessage: (id: string) => request<SendResponse>("POST", `/messages/${enc(id)}/retry`, { sendRoute: true }),
  resolveMessage: (id: string, body: ResolveRequest) => request<ResolveResponse>("POST", `/messages/${enc(id)}/resolve`, { body }),

  /** Addresses of the project that bounced or complained before, for a warning while composing. */
  listBounced: (projectId: string) => request<BouncedListResponse>("GET", `/projects/${enc(projectId)}/bounced`),

  /** Senders whose remote images load without asking, per project. */
  listImageSenders: (projectId: string) => request<ImageSenderListResponse>("GET", `/projects/${enc(projectId)}/image-senders`),
  addImageSender: (projectId: string, address: string) =>
    request<ImageSenderResponse>("POST", `/projects/${enc(projectId)}/image-senders`, { body: { address } }),
  removeImageSender: (projectId: string, address: string) =>
    request<void>("DELETE", `/projects/${enc(projectId)}/image-senders/${enc(address)}`),

  listAgents: () => request<AgentListResponse>("GET", "/agents"),
  /** The response carries the agent's key: the one time it is ever shown. */
  createAgent: (body: CreateAgentRequest) => request<AgentKeyResponse>("POST", "/agents", { body }),
  updateAgent: (id: string, body: UpdateAgentRequest) => request<AgentResponse>("PATCH", `/agents/${enc(id)}`, { body }),
  deleteAgent: (id: string) => request<void>("DELETE", `/agents/${enc(id)}`),
  revokeAgent: (id: string) => request<AgentResponse>("POST", `/agents/${enc(id)}/revoke`),
  /** A new key; the old one stops working. Shown once, like at creation. */
  rotateAgentKey: (id: string) => request<AgentKeyResponse>("POST", `/agents/${enc(id)}/rotate`),

  /** The approval page: the authorization request's details, and a one-time handle bound to this browser. */
  beginConnect: (query: string) => request<BeginConnectResponse>("POST", "/oauth/authorize", { body: { query } }),
  approveConnect: (body: ApproveConnectRequest) => request<ConnectDecisionResponse>("POST", "/oauth/approve", { body }),
  denyConnect: (handle: string) => request<ConnectDecisionResponse>("POST", "/oauth/deny", { body: { handle } }),

  pushStatus: () => request<PushStatusResponse>("GET", "/push"),
  subscribePush: (body: SubscribePushRequest) => request<PushSubscriptionResponse>("POST", "/push/subscriptions", { body }),
  updatePushSubscription: (id: string, body: UpdatePushSubscriptionRequest) =>
    request<PushSubscriptionResponse>("PATCH", `/push/subscriptions/${enc(id)}`, { body }),
  deletePushSubscription: (id: string) => request<void>("DELETE", `/push/subscriptions/${enc(id)}`),
  testPushSubscription: (id: string) => request<PushTestResponse>("POST", `/push/subscriptions/${enc(id)}/test`),
};
