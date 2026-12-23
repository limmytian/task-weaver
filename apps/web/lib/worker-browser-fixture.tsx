import { ProjectStatusAction, TaskProgress, RequirementProgress } from '../components/progress-controls';
import { KanbanBoard } from '../components/kanban-board';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import superjson from 'superjson';
import { trpc } from '../trpc/client';
import { ThinWorkerStatus } from '../components/thin-worker-status';
import AttentionPage from '../app/projects/attention/page';
import { SidebarProvider } from '../components/ui/sidebar';

declare const fixture: { projectId: string; requirementId: string; taskId: string; csrf: string };
const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const client = trpc.createClient({ links: [httpBatchLink({ url: '/api/trpc', transformer: superjson, headers: () => ({ 'x-csrf-token': fixture.csrf }) })] });
function ProgressFixture() {
  const project = trpc.project.get.useQuery({ id: fixture.projectId }).data;
  const requirement = trpc.requirement.get.useQuery({ id: fixture.requirementId }).data;
  const task = trpc.task.get.useQuery({ id: fixture.taskId }).data;
  return <div>
    {project && <ProjectStatusAction {...project} />}
    {requirement && <RequirementProgress {...requirement} />}
    {task && <TaskProgress {...task} />}
  </div>;
}
createRoot(document.getElementById('root')!).render(<trpc.Provider client={client} queryClient={query}><QueryClientProvider client={query}><SidebarProvider><div>{location.pathname === "/board" ? <KanbanBoard projectId={fixture.projectId} onTaskClick={() => undefined} /> : location.pathname === "/progress" ? <ProgressFixture /> : <><AttentionPage /><ThinWorkerStatus projectId={fixture.projectId} /></>}</div></SidebarProvider></QueryClientProvider></trpc.Provider>);
