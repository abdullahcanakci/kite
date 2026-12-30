import { keepPreviousData, useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "./client";
import type {
  ComposeRequest,
  CreateAddressRequest,
  ApproveConnectRequest,
  CreateAgentRequest,
  CreateProjectRequest,
  CreateTemplateRequest,
  MessageListQuery,
  ProjectDetail,
  PushStatus,
  RunSetupRequest,
  RenderTemplateRequest,
  ResolveRequest,
  SubscribePushRequest,
  UpdatePushSubscriptionRequest,
  TemplatePreviewRequest,
  UpdateAddressRequest,
  UpdateAgentRequest,
  UpdateDraftRequest,
  UpdateProjectRequest,
  UpdateTemplateRequest,
} from "./types";

/** Query keys in one place, so mutations invalidate exactly what they change. */
export const keys = {
  me: ["me"] as const,
  projects: ["projects"] as const,
  project: (id: string) => ["projects", id] as const,
  templates: ["templates"] as const,
  template: (projectId: string, id: string) => ["templates", projectId, id] as const,
  render: (projectId: string, id: string, variables: Record<string, string>, updatedAt: string) =>
    ["render", projectId, id, variables, updatedAt] as const,
  messages: ["messages"] as const,
  messageList: (filter: MessageListQuery) => ["messages", "list", filter] as const,
  messagePages: (filter: Omit<MessageListQuery, "cursor">) => ["messages", "pages", filter] as const,
  message: (id: string) => ["messages", "one", id] as const,
  counts: ["messages", "counts"] as const,
  preview: (body: TemplatePreviewRequest) => ["preview", body] as const,
  agents: ["agents"] as const,
  bounced: (projectId: string) => ["bounced", projectId] as const,
  imageSenders: (projectId: string) => ["image-senders", projectId] as const,
  setup: ["setup"] as const,
  zones: ["setup", "zones"] as const,
  projectSetup: (id: string) => ["setup", "project", id] as const,
  push: ["push"] as const,
};

/** Retry network blips, never a 4xx: those will not change by asking again. */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) return false;
  return failureCount < 2;
}

// ---- Me

export const useMe = () => useQuery({ queryKey: keys.me, queryFn: api.me, staleTime: 5 * 60_000 });

// ---- Projects

export const useProjects = () => useQuery({ queryKey: keys.projects, queryFn: async () => (await api.listProjects()).projects });

export const useProject = (id: string | undefined) =>
  useQuery({ queryKey: keys.project(id ?? ""), queryFn: async () => (await api.getProject(id!)).project, enabled: !!id });

export function useCreateProject() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: CreateProjectRequest) => (await api.createProject(body)).project,
    onSuccess: () => Promise.all([client.invalidateQueries({ queryKey: keys.projects }), client.invalidateQueries({ queryKey: keys.zones })]),
  });
}

export function useUpdateProject(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: UpdateProjectRequest) => (await api.updateProject(id, body)).project,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.projects }),
  });
}

/** Looks the project's records up in public DNS. The server stores the statuses; the caches take them from the answer. */
export function useDnsCheck(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.checkProjectDns(projectId),
    onSuccess: ({ project }) => {
      client.setQueryData(keys.project(projectId), project);
      return client.invalidateQueries({ queryKey: keys.projects, exact: true });
    },
  });
}

// ---- Cloudflare setup automation

/**
 * Whether Kite can set domains up in Cloudflare itself. Anything but a clear "available" (an error,
 * an older server without the route) counts as not available, so the panel falls back to the manual steps.
 */
export function useSetupAvailable(): { available: boolean; isPending: boolean } {
  const query = useQuery({ queryKey: keys.setup, queryFn: api.setupAvailability, staleTime: 5 * 60_000, retry: false });
  return { available: query.data?.available === true, isPending: query.isPending };
}

export const useZones = (enabled: boolean) =>
  useQuery({ queryKey: keys.zones, queryFn: async () => (await api.listZones()).zones, enabled, staleTime: 60_000 });

export const useProjectSetup = (id: string, enabled = true) =>
  useQuery({ queryKey: keys.projectSetup(id), queryFn: async () => (await api.getProjectSetup(id)).setup, enabled });

export function useRunSetup(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: RunSetupRequest = {}) => api.runSetup(projectId, body),
    onSuccess: ({ project }) => {
      client.setQueryData(keys.project(projectId), project);
      // The stored state has every step's last result; this run's answer may hold only some.
      void client.invalidateQueries({ queryKey: keys.projectSetup(projectId) });
      return client.invalidateQueries({ queryKey: keys.projects, exact: true });
    },
  });
}

export function useDeleteProject() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteProject(id),
    onSuccess: (_result, id) => {
      client.removeQueries({ queryKey: keys.project(id) });
      return Promise.all([
        client.invalidateQueries({ queryKey: keys.projects }),
        client.invalidateQueries({ queryKey: keys.templates }),
        client.invalidateQueries({ queryKey: keys.messages }),
        client.invalidateQueries({ queryKey: keys.zones }),
      ]);
    },
  });
}

// ---- Addresses (always reloads the project they belong to)

export function useCreateAddress(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: CreateAddressRequest) => (await api.createAddress(projectId, body)).address,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.project(projectId) }),
  });
}

export function useUpdateAddress(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, body }: { id: string; body: UpdateAddressRequest }) => (await api.updateAddress(id, body)).address,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.project(projectId) }),
  });
}

export function useDeleteAddress(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteAddress(id),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.project(projectId) }),
  });
}

// ---- Templates

export const useTemplates = () => useQuery({ queryKey: keys.templates, queryFn: async () => (await api.listTemplates()).templates });

export const useTemplate = (projectId: string | undefined, id: string | undefined) =>
  useQuery({
    queryKey: keys.template(projectId ?? "", id ?? ""),
    queryFn: async () => (await api.getTemplate(projectId!, id!)).template,
    enabled: !!projectId && !!id,
  });

export function useCreateTemplate() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ projectId, body }: { projectId: string; body: CreateTemplateRequest }) =>
      (await api.createTemplate(projectId, body)).template,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.templates }),
  });
}

export function useUpdateTemplate(projectId: string, id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: UpdateTemplateRequest) => (await api.updateTemplate(projectId, id, body)).template,
    onSuccess: (template) => {
      client.setQueryData(keys.template(projectId, id), template);
      return client.invalidateQueries({ queryKey: keys.templates, exact: true });
    },
  });
}

export function useDeleteTemplate() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, id }: { projectId: string; id: string }) => api.deleteTemplate(projectId, id),
    onSuccess: (_result, { projectId, id }) => {
      client.removeQueries({ queryKey: keys.template(projectId, id) });
      return client.invalidateQueries({ queryKey: keys.templates, exact: true });
    },
  });
}

/**
 * The saved template rendered with these sample values. `updatedAt` is part of the key so a save
 * re-renders. The endpoint renders the stored template only, never unsaved edits.
 */
export const useRenderedTemplate = (projectId: string, id: string | undefined, variables: Record<string, string>, updatedAt: string) =>
  useQuery({
    queryKey: keys.render(projectId, id ?? "", variables, updatedAt),
    queryFn: async () => {
      const body: RenderTemplateRequest = { variables, use_samples: true };
      return (await api.renderTemplate(projectId, id!, body)).rendered;
    },
    enabled: !!id,
    placeholderData: keepPreviousData,
  });

/**
 * Unsaved template content rendered by the API, for the editor's live preview. Pass a debounced
 * body; `null` while there is nothing to render.
 */
export const useTemplatePreview = (body: TemplatePreviewRequest | null) =>
  useQuery({
    queryKey: keys.preview(body ?? { project_id: "", subject: "" }),
    queryFn: async () => (await api.previewTemplate(body!)).rendered,
    enabled: body !== null,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

// ---- Messages

export const useMessages = (filter: MessageListQuery, options: { refetchInterval?: number; enabled?: boolean } = {}) =>
  useQuery({
    queryKey: keys.messageList(filter),
    queryFn: () => api.listMessages(filter),
    refetchInterval: options.refetchInterval,
    enabled: options.enabled ?? true,
  });

/** A message list a page at a time, newest first; `fetchNextPage` follows `next_cursor`. */
export const useMessagePages = (filter: Omit<MessageListQuery, "cursor">) =>
  useInfiniteQuery({
    queryKey: keys.messagePages(filter),
    queryFn: ({ pageParam }) => api.listMessages({ ...filter, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
  });

export const useMessage = (id: string | undefined) =>
  useQuery({ queryKey: keys.message(id ?? ""), queryFn: async () => (await api.getMessage(id!)).message, enabled: !!id });

/** Numbers for the navigation badges. Under "messages", so anything that changes a message refreshes them. */
export const useCounts = () => useQuery({ queryKey: keys.counts, queryFn: api.counts, refetchInterval: 60_000 });

export function useSendMessage() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.sendMessage,
    onSettled: () => client.invalidateQueries({ queryKey: keys.messages }),
  });
}

/** Every message list and the draft badge change when a message is drafted, sent or settled. */
function useInvalidateMessages() {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: keys.messages });
}

export function useCreateDraft() {
  const invalidate = useInvalidateMessages();
  return useMutation({
    mutationFn: (body: ComposeRequest & { mode: "draft" }) => api.createDraft(body),
    onSettled: invalidate,
  });
}

export function useUpdateDraft() {
  const invalidate = useInvalidateMessages();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateDraftRequest }) => api.updateDraft(id, body),
    onSettled: invalidate,
  });
}

/** Resolves with `sent: false` (HTTP 502) when Cloudflare refused it; 409 `draft_changed` is thrown. */
export function useApproveDraft() {
  const invalidate = useInvalidateMessages();
  return useMutation({
    mutationFn: ({ id, version }: { id: string; version: string }) => api.approveDraft(id, version),
    onSettled: invalidate,
  });
}

export function useDiscardDraft() {
  const invalidate = useInvalidateMessages();
  return useMutation({ mutationFn: (id: string) => api.discardDraft(id), onSettled: invalidate });
}

/**
 * Deletes for good. Everything about messages reloads except the deleted one, which may still be on
 * screen until the caller leaves it and would only flash "does not exist"; it is marked stale instead.
 */
export function useDeleteMessage() {
  const client = useQueryClient();
  const invalidate = useInvalidateMessages();
  return useMutation({
    mutationFn: (id: string) => api.deleteMessage(id),
    onSuccess: (_result, id) => {
      const own = JSON.stringify(keys.message(id));
      void client.invalidateQueries({ queryKey: keys.message(id), refetchType: "none" });
      void client.invalidateQueries({ queryKey: keys.messages, predicate: (query) => JSON.stringify(query.queryKey) !== own });
    },
    onError: invalidate,
  });
}

export function useRetryMessage() {
  const invalidate = useInvalidateMessages();
  return useMutation({ mutationFn: (id: string) => api.retryMessage(id), onSettled: invalidate });
}

export function useResolveMessage() {
  const invalidate = useInvalidateMessages();
  return useMutation({
    mutationFn: ({ id, outcome }: { id: string; outcome: ResolveRequest["outcome"] }) => api.resolveMessage(id, { outcome }),
    onSettled: invalidate,
  });
}

/** Every project with its addresses, for sender pickers and agent permissions. */
export function useProjectDetails(): { data: ProjectDetail[] | undefined; isPending: boolean; isError: boolean; error: unknown; refetch: () => void } {
  const projects = useProjects();
  const details = useQueries({
    queries: (projects.data ?? []).map((project) => ({
      queryKey: keys.project(project.id),
      queryFn: async () => (await api.getProject(project.id)).project,
    })),
  });
  const failed = projects.error ?? details.find((query) => query.isError)?.error ?? null;
  const ready = projects.isSuccess && details.every((query) => query.isSuccess);
  return {
    data: ready ? details.map((query) => query.data!) : undefined,
    isPending: !failed && !ready,
    isError: !!failed,
    error: failed,
    refetch: () => {
      void projects.refetch();
      details.forEach((query) => void query.refetch());
    },
  };
}

export const useBounced = (projectId: string | undefined) =>
  useQuery({
    queryKey: keys.bounced(projectId ?? ""),
    queryFn: async () => (await api.listBounced(projectId!)).bounced,
    enabled: !!projectId,
    staleTime: 60_000,
  });

// ---- Senders whose remote images load automatically

export const useImageSenders = (projectId: string | undefined) =>
  useQuery({
    queryKey: keys.imageSenders(projectId ?? ""),
    queryFn: async () => (await api.listImageSenders(projectId!)).senders,
    enabled: !!projectId,
    staleTime: 60_000,
  });

export function useAddImageSender(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (address: string) => (await api.addImageSender(projectId, address)).sender,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.imageSenders(projectId) }),
  });
}

export function useRemoveImageSender(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (address: string) => api.removeImageSender(projectId, address),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.imageSenders(projectId) }),
  });
}

// ---- Agents

export const useAgents = () => useQuery({ queryKey: keys.agents, queryFn: async () => (await api.listAgents()).agents });

/**
 * Create and rotate answer with the key. The caller keeps it in component state for the key modal
 * and calls `reset()` so it does not stay in the mutation cache; `gcTime: 0` drops it at once.
 */
export function useCreateAgent() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateAgentRequest) => api.createAgent(body),
    gcTime: 0,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.agents }),
  });
}

export function useRotateAgentKey() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.rotateAgentKey(id),
    gcTime: 0,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.agents }),
  });
}

export function useUpdateAgent() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, body }: { id: string; body: UpdateAgentRequest }) => (await api.updateAgent(id, body)).agent,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.agents }),
  });
}

export function useRevokeAgent() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => (await api.revokeAgent(id)).agent,
    onSuccess: () => client.invalidateQueries({ queryKey: keys.agents }),
  });
}

export function useDeleteAgent() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteAgent(id),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.agents }),
  });
}

// ---- Connecting an app (the OAuth approval page)

/**
 * Opens the approval for the authorization request in `query` (the /oauth/authorize query string).
 * Asked once per page: each call starts a new one-time consent transaction on the server, so it is
 * never refetched or retried.
 */
export const useConnectRequest = (query: string) =>
  useQuery({
    queryKey: ["connect", query] as const,
    queryFn: () => api.beginConnect(query),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

export function useApproveConnect() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ApproveConnectRequest) => api.approveConnect(body),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.agents }),
  });
}

export const useDenyConnect = () => useMutation({ mutationFn: (handle: string) => api.denyConnect(handle) });

// ---- Push notifications (this device and the device list)

export const usePushStatus = () => useQuery({ queryKey: keys.push, queryFn: api.pushStatus });

export function useSubscribePush() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (body: SubscribePushRequest) => (await api.subscribePush(body)).subscription,
    onSettled: () => client.invalidateQueries({ queryKey: keys.push }),
  });
}

/** Optimistic: a checkbox flips at once, and flips back if the server refuses. */
export function useUpdatePushSubscription() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, body }: { id: string; body: UpdatePushSubscriptionRequest }) => (await api.updatePushSubscription(id, body)).subscription,
    onMutate: async ({ id, body }) => {
      await client.cancelQueries({ queryKey: keys.push });
      const before = client.getQueryData<PushStatus>(keys.push);
      if (before) {
        client.setQueryData<PushStatus>(keys.push, {
          ...before,
          subscriptions: before.subscriptions.map((sub) =>
            sub.id === id
              ? { ...sub, ...(body.label !== undefined ? { label: body.label } : {}), ...(body.hide_details !== undefined ? { hide_details: body.hide_details } : {}), events: { ...sub.events, ...body.events } }
              : sub,
          ),
        });
      }
      return { before };
    },
    onError: (_error, _vars, context) => {
      if (context?.before) client.setQueryData(keys.push, context.before);
    },
    onSettled: () => client.invalidateQueries({ queryKey: keys.push }),
  });
}

export function useDeletePushSubscription() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deletePushSubscription(id),
    onSettled: () => client.invalidateQueries({ queryKey: keys.push }),
  });
}

export function useTestPush() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.testPushSubscription(id),
    onSettled: () => client.invalidateQueries({ queryKey: keys.push }),
  });
}
