import {
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  AuthSessionResponseDto,
  CreateProjectInput,
  DeployTarget,
  LoginInput,
  PrepareDeploymentInput,
  QueueDeploymentInput,
  RetryDeploymentRunInput,
  SaveAppConfigInput,
  SelectRepositoryInput,
  SignupInput,
  UpdateAccountInput,
  UpdateBranchInput,
  UpdateProjectInput,
  UpsertVariableInput,
} from '@deployforge/contracts';
import { api } from './api';

export const queryKeys = {
  session: ['auth', 'session'] as const,
  projects: ['projects'] as const,
  project: (id: string) => ['projects', id] as const,
  githubStatus: ['github', 'status'] as const,
  githubRepos: (projectId: string) => ['projects', projectId, 'github', 'repos'] as const,
  projectRepo: (projectId: string) => ['projects', projectId, 'repository'] as const,
  projectBranches: (projectId: string) => ['projects', projectId, 'branches'] as const,
  projectConfig: (projectId: string, target: DeployTarget) =>
    ['projects', projectId, 'config', target] as const,
  projectDeployments: (projectId: string) => ['projects', projectId, 'deployments'] as const,
  projectRuns: (projectId: string) => ['projects', projectId, 'runs'] as const,
  projectRun: (projectId: string, runId: string) =>
    ['projects', projectId, 'runs', runId] as const,
};

export function useSessionQuery() {
  return useQuery({
    queryKey: queryKeys.session,
    queryFn: () => api.getSession(),
    staleTime: 30_000,
    retry: false,
  });
}

export function useSignupMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SignupInput) => api.signup(input),
    onSuccess: (session) => {
      queryClient.setQueryData(queryKeys.session, session);
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
}

export function useLoginMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: LoginInput) => api.login(input),
    onSuccess: (session) => {
      queryClient.setQueryData(queryKeys.session, session);
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
}

export function useLogoutMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.logout(),
    onSuccess: () => {
      queryClient.setQueryData(queryKeys.session, null);
      queryClient.removeQueries({ queryKey: queryKeys.projects });
      queryClient.removeQueries({ queryKey: queryKeys.githubStatus });
    },
  });
}

export function useUpdateAccountMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateAccountInput) => api.updateAccount(input),
    onSuccess: (updatedUser) => {
      queryClient.setQueryData<AuthSessionResponseDto | null>(
        queryKeys.session,
        (current) => (current ? { ...current, user: updatedUser } : current),
      );
    },
  });
}

export function useProjectsQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projects,
    queryFn: () => api.listProjects(),
    enabled,
  });
}

export function useProjectQuery(id: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.project(id || ''),
    queryFn: () => api.getProject(id!),
    enabled: enabled && Boolean(id),
    retry: false,
  });
}

export function useCreateProjectMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateProjectInput) => api.createProject(input),
    onSuccess: (created) => {
      queryClient.setQueryData(queryKeys.project(created.id), created);
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
}

export function useUpdateProjectMutation(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateProjectInput) => api.updateProject(id, input),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.project(id), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
}

export function useDeleteProjectMutation(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.deleteProject(id),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: queryKeys.project(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
}

export function useGitHubStatusQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.githubStatus,
    queryFn: () => api.getGitHubStatus(),
    enabled,
    retry: false,
  });
}

export function useProjectRepositoryQuery(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectRepo(projectId),
    queryFn: () => api.getProjectRepository(projectId),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useGitHubReposQuery(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.githubRepos(projectId),
    queryFn: () => api.listGitHubRepositories(projectId),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useProjectBranchesQuery(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectBranches(projectId),
    queryFn: () => api.listProjectBranches(projectId),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useSelectRepositoryMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SelectRepositoryInput) =>
      api.selectProjectRepository(projectId, input),
    onSuccess: (binding) => {
      queryClient.setQueryData(queryKeys.projectRepo(projectId), binding);
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectBranches(projectId) });
    },
  });
}

export function useUpdateBranchMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateBranchInput) =>
      api.updateProjectBranch(projectId, input),
    onSuccess: (binding) => {
      queryClient.setQueryData(queryKeys.projectRepo(projectId), binding);
    },
  });
}

export function useDisconnectRepositoryMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.disconnectProjectRepository(projectId),
    onSuccess: () => {
      queryClient.setQueryData(queryKeys.projectRepo(projectId), null);
      queryClient.removeQueries({ queryKey: queryKeys.projectBranches(projectId) });
    },
  });
}

export function useDisconnectGitHubUserMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.disconnectGitHubUser(),
    onSuccess: () => {
      queryClient.setQueryData(queryKeys.projectRepo(projectId), null);
      queryClient.removeQueries({ queryKey: queryKeys.githubRepos(projectId) });
      queryClient.removeQueries({ queryKey: queryKeys.projectBranches(projectId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.githubStatus });
    },
  });
}

export function useProjectConfigQuery(
  projectId: string,
  target: DeployTarget,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.projectConfig(projectId, target),
    queryFn: () => api.getProjectConfig(projectId, target),
    enabled: enabled && Boolean(projectId),
  });
}

export function useSaveProjectConfigMutation(projectId: string, target: DeployTarget) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveAppConfigInput) => api.saveProjectConfig(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectConfig(projectId, target),
      });
    },
  });
}

export function useUpsertVariableMutation(projectId: string, target: DeployTarget) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpsertVariableInput) =>
      api.upsertProjectVariable(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectConfig(projectId, target),
      });
    },
  });
}

export function useDeleteVariableMutation(projectId: string, target: DeployTarget) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (key: string) => api.deleteProjectVariable(projectId, target, key),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectConfig(projectId, target),
      });
    },
  });
}

export function usePreparedDeploymentsQuery(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectDeployments(projectId),
    queryFn: () => api.listPreparedDeployments(projectId),
    enabled: enabled && Boolean(projectId),
  });
}

export function usePrepareDeploymentMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PrepareDeploymentInput) =>
      api.prepareDeployment(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectDeployments(projectId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRepo(projectId),
      });
    },
  });
}

export function useDeploymentRunsQuery(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectRuns(projectId),
    queryFn: () => api.listDeploymentRuns(projectId),
    enabled: enabled && Boolean(projectId),
  });
}

export function useDeploymentRunDetailQuery(
  projectId: string,
  runId: string | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: queryKeys.projectRun(projectId, runId || ''),
    queryFn: () => api.getDeploymentRun(projectId, runId!),
    enabled: enabled && Boolean(projectId) && Boolean(runId),
    retry: false,
  });
}

export function useQueueDeploymentMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: QueueDeploymentInput) =>
      api.queueDeployment(projectId, input),
    onSuccess: (run) => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRuns(projectId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRun(projectId, run.id),
      });
    },
  });
}

export function useCancelDeploymentRunMutation(projectId: string, runId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.cancelDeploymentRun(projectId, runId),
    onSuccess: (detail) => {
      queryClient.setQueryData(queryKeys.projectRun(projectId, runId), detail);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRuns(projectId),
      });
    },
  });
}

export function useRetryDeploymentRunMutation(projectId: string, runId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RetryDeploymentRunInput) =>
      api.retryDeploymentRun(projectId, runId, input),
    onSuccess: (newRun) => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRuns(projectId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRun(projectId, newRun.id),
      });
    },
  });
}
