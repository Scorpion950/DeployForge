import {
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  AuthSessionResponseDto,
  CreateProjectInput,
  LoginInput,
  SignupInput,
  UpdateAccountInput,
  UpdateProjectInput,
} from '@deployforge/contracts';
import { api } from './api';

export const queryKeys = {
  session: ['auth', 'session'] as const,
  projects: ['projects'] as const,
  project: (id: string) => ['projects', id] as const,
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
