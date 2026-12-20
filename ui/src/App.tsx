import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { ApiRequestError } from "./api/client";
import { keys, shouldRetry } from "./api/hooks";
import { ToastProvider } from "./components/Toast";
import { AgentsScreen } from "./screens/agents/AgentsScreen";
import { ConnectScreen } from "./screens/agents/ConnectScreen";
import { ComposeScreen } from "./screens/compose/ComposeScreen";
import { ReplyScreen } from "./screens/compose/Reply";
import { DraftEditScreen } from "./screens/drafts/DraftEditScreen";
import { DeviceScreen } from "./screens/device/DeviceScreen";
import { DraftsScreen } from "./screens/drafts/DraftsScreen";
import { InboxScreen } from "./screens/inbox/InboxScreen";
import { AddProject } from "./screens/projects/AddProject";
import { ProjectsScreen } from "./screens/projects/ProjectsScreen";
import { TemplatesScreen } from "./screens/templates/TemplatesScreen";
import { NotFound } from "./screens/NotFound";
import { SentScreen } from "./screens/sent/SentScreen";
import { AppShell } from "./shell/AppShell";
import { AuthGate } from "./shell/AuthGate";
import { ErrorBoundary } from "./shell/ErrorBoundary";

/**
 * One QueryClient per app. A 401 (or no answer at all) can mean the Access session is gone, so /api/me
 * is asked again and AuthGate shows the sign-in screen if it fails too.
 */
export function createQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        // Status 0 too: an expired Access session answers fetch with a cross-site redirect it cannot follow.
        if (error instanceof ApiRequestError && (error.status === 401 || error.status === 0) && query.queryKey[0] !== keys.me[0]) {
          void client.invalidateQueries({ queryKey: keys.me });
        }
      },
    }),
    defaultOptions: {
      queries: { retry: shouldRetry, refetchOnWindowFocus: true, staleTime: 15_000 },
      mutations: { retry: false },
    },
  });
  return client;
}

/** The routes. Screens with a rail entry have no back arrow; every other page has one. */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/inbox" replace />} />
      <Route path="/inbox" element={<InboxScreen />} />
      <Route path="/inbox/:messageId" element={<InboxScreen />} />
      <Route path="/inbox/:messageId/reply" element={<ReplyScreen />} />
      <Route path="/compose" element={<ComposeScreen />} />
      <Route path="/sent" element={<SentScreen />} />
      <Route path="/sent/:messageId" element={<SentScreen />} />
      <Route path="/drafts" element={<DraftsScreen />} />
      <Route path="/drafts/:messageId" element={<DraftsScreen />} />
      <Route path="/drafts/:messageId/edit" element={<DraftEditScreen />} />
      <Route path="/templates" element={<TemplatesScreen />} />
      <Route path="/templates/new" element={<TemplatesScreen />} />
      <Route path="/templates/:projectId/:templateId" element={<TemplatesScreen />} />
      <Route path="/agents" element={<AgentsScreen />} />
      <Route path="/projects" element={<ProjectsScreen />} />
      <Route path="/projects/new" element={<AddProject />} />
      <Route path="/projects/:projectId" element={<ProjectsScreen />} />
      <Route path="/projects/:projectId/setup/:step" element={<AddProject />} />
      <Route path="/device" element={<DeviceScreen />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

/**
 * The approval page for connecting an app (/oauth/authorize, where the app sends the browser)
 * stands alone, without the navigation; everything else is inside the shell.
 */
export function RootRoutes() {
  return (
    <Routes>
      <Route path="/oauth/authorize" element={<ConnectScreen />} />
      <Route
        path="*"
        element={
          <AppShell>
            <AppRoutes />
          </AppShell>
        }
      />
    </Routes>
  );
}

/** Providers without the router, so tests can wrap screens in a MemoryRouter. */
export function Providers({ client, children }: { client: QueryClient; children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <ToastProvider>{children}</ToastProvider>
    </QueryClientProvider>
  );
}

export function App() {
  const [client] = useState(createQueryClient);
  return (
    <ErrorBoundary>
      <Providers client={client}>
        <BrowserRouter>
          <AuthGate>
            <RootRoutes />
          </AuthGate>
        </BrowserRouter>
      </Providers>
    </ErrorBoundary>
  );
}
