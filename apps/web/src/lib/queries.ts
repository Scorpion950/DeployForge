import {
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  ApproveInfraPlanInput,
  AuditOutcome,
  AuthSessionResponseDto,
  CreateProjectInput,
  DeleteEcrImagesInput,
  DeployArtifactInput,
  DeployPreparedInput,
  DeployTarget,
  ExecuteInfraPlanInput,
  LinkPendingAwsDeployInput,
  LoginInput,
  MonitoringTimeRange,
  PrepareDeploymentInput,
  QueueDeploymentInput,
  QueueInfraOperationInput,
  RejectInfraPlanInput,
  ResumeAutomationRuleInput,
  RetireReleaseInput,
  RetryDeploymentRunInput,
  RollbackReleaseInput,
  RuntimeLifecycleActionInput,
  SaveAppConfigInput,
  SaveInfraConfigInput,
  SelectRepositoryInput,
  SignupInput,
  UpdateAccountInput,
  UpdateAutomationRuleInput,
  UpdateBranchInput,
  UpdateMonitoringPreferencesInput,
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
  projectBuildStatus: (projectId: string) =>
    ['projects', projectId, 'build-status'] as const,
  projectRuntime: (projectId: string, target: DeployTarget = 'LOCAL') =>
    ['projects', projectId, 'runtime', target] as const,
  projectReleases: (projectId: string, target: DeployTarget = 'LOCAL', cursor?: string) =>
    ['projects', projectId, 'releases', target, cursor ?? 'first'] as const,
  projectAutomation: (projectId: string) =>
    ['projects', projectId, 'automation'] as const,
  awsRuntimeStatus: ['infra', 'aws-runtime-status'] as const,
  projectEcrImages: (projectId: string) =>
    ['projects', projectId, 'infrastructure', 'ecr-images'] as const,
  infraStatus: ['infra', 'status'] as const,
  projectInfra: (projectId: string) =>
    ['projects', projectId, 'infrastructure'] as const,
  notifications: (unreadOnly = false) =>
    ['notifications', unreadOnly ? 'unread' : 'all'] as const,
  projectMonitoring: (
    projectId: string,
    target: DeployTarget = 'LOCAL',
    range: MonitoringTimeRange = '1h',
  ) => ['projects', projectId, 'monitoring', target, range] as const,
  projectActivity: (projectId: string, outcome?: AuditOutcome, cursor?: string) =>
    ['projects', projectId, 'activity', outcome ?? 'all', cursor ?? 'first'] as const,
  operatorOverview: (range: MonitoringTimeRange = '1h') =>
    ['operator', 'overview', range] as const,
  operatorAudit: (filtersKey: string) => ['operator', 'audit', filtersKey] as const,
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
      queryClient.clear();
      queryClient.setQueryData(queryKeys.session, session);
    },
  });
}

export function useLoginMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: LoginInput) => api.login(input),
    onSuccess: (session) => {
      queryClient.clear();
      queryClient.setQueryData(queryKeys.session, session);
    },
  });
}

export function useLogoutMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.logout(),
    onSuccess: () => {
      queryClient.clear();
      queryClient.setQueryData(queryKeys.session, null);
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
    onSuccess: async () => {
      await queryClient.cancelQueries({ queryKey: queryKeys.project(id) });
      queryClient.removeQueries({ queryKey: queryKeys.project(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects, exact: true });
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

export function useProjectBuildStatusQuery(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectBuildStatus(projectId),
    queryFn: () => api.getProjectBuildStatus(projectId),
    enabled: enabled && Boolean(projectId),
    retry: false,
    staleTime: 15_000,
  });
}

export function useStartBuildMutation(projectId: string, runId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.startDeploymentBuild(projectId, runId),
    onSuccess: (detail) => {
      queryClient.setQueryData(queryKeys.projectRun(projectId, runId), detail);
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRuns(projectId),
      });
    },
  });
}

export function useProjectRuntimeQuery(
  projectId: string,
  enabled: boolean,
  target: DeployTarget = 'LOCAL',
) {
  return useQuery({
    queryKey: queryKeys.projectRuntime(projectId, target),
    queryFn: () => api.getProjectRuntime(projectId, target),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useAwsRuntimeStatusQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.awsRuntimeStatus,
    queryFn: () => api.getAwsRuntimeStatus(),
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useDeployFromPreparedMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DeployPreparedInput) => api.deployFromPrepared(projectId, input),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectRuns(projectId) });
      void queryClient.invalidateQueries({
        queryKey: ['projects', projectId, 'runtime'],
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectRun(projectId, res.run.id) });
    },
  });
}

export function useDeployArtifactMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DeployArtifactInput) => api.deployExistingArtifact(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['projects', projectId, 'runtime'],
      });
    },
  });
}

export function useRedeployArtifactMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DeployArtifactInput) => api.redeployArtifact(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['projects', projectId, 'runtime'],
      });
    },
  });
}

export function useStartRuntimeMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RuntimeLifecycleActionInput) => api.startRuntime(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['projects', projectId, 'runtime'],
      });
    },
  });
}

export function useStopRuntimeMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RuntimeLifecycleActionInput) => api.stopRuntime(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['projects', projectId, 'runtime'],
      });
    },
  });
}

export function useRestartRuntimeMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RuntimeLifecycleActionInput) => api.restartRuntime(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['projects', projectId, 'runtime'],
      });
    },
  });
}

export function useRemoveRuntimeMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RuntimeLifecycleActionInput) => api.removeRuntime(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['projects', projectId, 'runtime'],
      });
    },
  });
}

export function useRefreshRuntimeMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RuntimeLifecycleActionInput) => api.refreshRuntime(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['projects', projectId, 'runtime'],
      });
    },
  });
}

export function useLinkPendingAwsDeployMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: LinkPendingAwsDeployInput) =>
      api.linkPendingAwsDeploy(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRuntime(projectId, 'AWS'),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useCancelPendingAwsDeployMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (pendingId: string) => api.cancelPendingAwsDeploy(projectId, pendingId),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projectRuntime(projectId, 'AWS'),
      });
    },
  });
}

export function useEcrImagesQuery(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectEcrImages(projectId),
    queryFn: () => api.getEcrImages(projectId),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useDeleteEcrImagesMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DeleteEcrImagesInput) => api.deleteEcrImages(projectId, input),
    onSuccess: (res) => {
      queryClient.setQueryData(queryKeys.projectEcrImages(projectId), res.inventory);
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useProjectInfraQuery(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectInfra(projectId),
    queryFn: () => api.getProjectInfra(projectId),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useSaveInfraConfigMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveInfraConfigInput) => api.saveInfraConfig(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useRequestInfraPlanMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: QueueInfraOperationInput) => api.requestInfraPlan(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useRequestInfraDriftCheckMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: QueueInfraOperationInput) => api.requestInfraDriftCheck(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useRequestInfraReconcilePlanMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: QueueInfraOperationInput) =>
      api.requestInfraReconcilePlan(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useRequestInfraDestroyPlanMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: QueueInfraOperationInput) =>
      api.requestInfraDestroyPlan(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useApproveInfraPlanMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { planId: string; input: ApproveInfraPlanInput }) =>
      api.approveInfraPlan(projectId, params.planId, params.input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useRejectInfraPlanMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { planId: string; input: RejectInfraPlanInput }) =>
      api.rejectInfraPlan(projectId, params.planId, params.input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useExecuteInfraPlanMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { planId: string; input: ExecuteInfraPlanInput }) =>
      api.executeInfraPlan(projectId, params.planId, params.input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useCancelInfraOperationMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (opId: string) => api.cancelInfraOperation(projectId, opId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useProjectReleasesQuery(
  projectId: string,
  target: DeployTarget = 'LOCAL',
  enabled = true,
  cursor?: string,
) {
  return useQuery({
    queryKey: queryKeys.projectReleases(projectId, target, cursor),
    queryFn: () => api.listProjectReleases(projectId, target, cursor),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useRollbackReleaseMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { releaseId: string; input: RollbackReleaseInput }) =>
      api.rollbackRelease(projectId, params.releaseId, params.input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'runtime'] });
      void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'releases'] });
      void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'monitoring'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectAutomation(projectId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
}

export function useRetireReleaseMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (params: { releaseId: string; input: RetireReleaseInput }) =>
      api.retireRelease(projectId, params.releaseId, params.input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'releases'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectEcrImages(projectId) });
    },
  });
}

export function useProjectAutomationQuery(projectId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.projectAutomation(projectId),
    queryFn: () => api.getProjectAutomation(projectId),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useUpdateAutomationMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateAutomationRuleInput) =>
      api.updateProjectAutomation(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectAutomation(projectId) });
    },
  });
}

export function useResumeAutomationMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ResumeAutomationRuleInput) =>
      api.resumeProjectAutomation(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectAutomation(projectId) });
    },
  });
}

export function useNotificationsQuery(enabled: boolean, unreadOnly = false) {
  return useQuery({
    queryKey: queryKeys.notifications(unreadOnly),
    queryFn: () => api.listNotifications({ unreadOnly, limit: 30 }),
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useMarkNotificationReadMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.markNotificationRead(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });
}

export function useMarkAllNotificationsReadMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.markAllNotificationsRead(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['notifications'] });
    },
  });
}

export function useProjectMonitoringQuery(
  projectId: string,
  target: DeployTarget = 'LOCAL',
  range: MonitoringTimeRange = '1h',
  enabled = true,
) {
  return useQuery({
    queryKey: queryKeys.projectMonitoring(projectId, target, range),
    queryFn: () => api.getProjectMonitoring(projectId, target, range),
    enabled: enabled && Boolean(projectId),
    refetchInterval: 30_000,
    retry: false,
  });
}

export function useUpdateCloudWatchPreferencesMutation(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateMonitoringPreferencesInput) =>
      api.updateProjectCloudWatchPreferences(projectId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'monitoring'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.projectInfra(projectId) });
    },
  });
}

export function useProjectActivityQuery(
  projectId: string,
  options?: { outcome?: AuditOutcome; cursor?: string },
  enabled = true,
) {
  return useQuery({
    queryKey: queryKeys.projectActivity(projectId, options?.outcome, options?.cursor),
    queryFn: () => api.listProjectActivity(projectId, options),
    enabled: enabled && Boolean(projectId),
    retry: false,
  });
}

export function useOperatorOverviewQuery(range: MonitoringTimeRange = '1h', enabled = true) {
  return useQuery({
    queryKey: queryKeys.operatorOverview(range),
    queryFn: () => api.getOperatorOverview(range),
    enabled,
    refetchInterval: 30_000,
    retry: false,
  });
}

export function useOperatorAuditQuery(
  options: {
    projectId?: string;
    action?: string;
    outcome?: AuditOutcome;
    target?: DeployTarget;
    cursor?: string;
  },
  enabled = true,
) {
  return useQuery({
    queryKey: queryKeys.operatorAudit(JSON.stringify(options)),
    queryFn: () => api.listPlatformAudit({ ...options, limit: 25 }),
    enabled,
    retry: false,
  });
}
