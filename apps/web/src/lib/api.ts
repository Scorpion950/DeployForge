import {
  type ApiErrorResponseDto,
  type AuthSessionResponseDto,
  type CreateProjectInput,
  CSRF_HEADER_NAME,
  type CsrfResponseDto,
  DEFAULT_API_BASE_URL,
  type LoginInput,
  type MessageResponseDto,
  type ProjectDto,
  type ProjectListResponseDto,
  type SignupInput,
  type UpdateAccountInput,
  type UpdateProjectInput,
  type UserDto,
} from '@deployforge/contracts';

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL?.replace(/\/+$/, '') || DEFAULT_API_BASE_URL;

export const APP_NAME = import.meta.env.VITE_APP_NAME || 'DeployForge';

let cachedCsrfToken: string | null = null;

export class ApiClientError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly errors?: Array<{ field: string; message: string }>;

  constructor(payload: ApiErrorResponseDto) {
    super(payload.message);
    this.name = 'ApiClientError';
    this.statusCode = payload.statusCode;
    this.code = payload.code;
    this.errors = payload.errors;
  }
}

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

export function setCachedCsrfToken(token: string | null): void {
  cachedCsrfToken = token;
}

async function ensureCsrfToken(): Promise<string> {
  const fromCookie = readCookie('df_csrf');
  if (fromCookie) {
    cachedCsrfToken = fromCookie;
    return fromCookie;
  }
  if (cachedCsrfToken) {
    return cachedCsrfToken;
  }

  const response = await fetch(`${API_BASE_URL}/auth/csrf`, {
    method: 'GET',
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error('Unable to initialize CSRF protection.');
  }
  const data = (await response.json()) as CsrfResponseDto;
  cachedCsrfToken = data.csrfToken;
  return data.csrfToken;
}

async function apiFetch<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: unknown;
  } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (method !== 'GET') {
    headers[CSRF_HEADER_NAME] = await ensureCsrfToken();
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    credentials: 'include',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (!response.ok) {
    let errorPayload: ApiErrorResponseDto;
    try {
      errorPayload = (await response.json()) as ApiErrorResponseDto;
    } catch {
      errorPayload = {
        statusCode: response.status,
        code: 'HTTP_ERROR',
        message: response.statusText || 'Request failed.',
        timestamp: new Date().toISOString(),
        path,
      };
    }
    throw new ApiClientError(errorPayload);
  }

  return (await response.json()) as T;
}

export const api = {
  async getSession(): Promise<AuthSessionResponseDto | null> {
    try {
      const session = await apiFetch<AuthSessionResponseDto>('/auth/session');
      setCachedCsrfToken(session.csrfToken);
      return session;
    } catch (error) {
      if (error instanceof ApiClientError && error.statusCode === 401) {
        setCachedCsrfToken(null);
        return null;
      }
      throw error;
    }
  },

  async signup(input: SignupInput): Promise<AuthSessionResponseDto> {
    const session = await apiFetch<AuthSessionResponseDto>('/auth/signup', {
      method: 'POST',
      body: input,
    });
    setCachedCsrfToken(session.csrfToken);
    return session;
  },

  async login(input: LoginInput): Promise<AuthSessionResponseDto> {
    const session = await apiFetch<AuthSessionResponseDto>('/auth/login', {
      method: 'POST',
      body: input,
    });
    setCachedCsrfToken(session.csrfToken);
    return session;
  },

  async logout(): Promise<MessageResponseDto> {
    const result = await apiFetch<MessageResponseDto>('/auth/logout', {
      method: 'POST',
    });
    setCachedCsrfToken(null);
    return result;
  },

  updateAccount(input: UpdateAccountInput): Promise<UserDto> {
    return apiFetch<UserDto>('/account', {
      method: 'PATCH',
      body: input,
    });
  },

  listProjects(): Promise<ProjectListResponseDto> {
    return apiFetch<ProjectListResponseDto>('/projects');
  },

  createProject(input: CreateProjectInput): Promise<ProjectDto> {
    return apiFetch<ProjectDto>('/projects', {
      method: 'POST',
      body: input,
    });
  },

  getProject(id: string): Promise<ProjectDto> {
    return apiFetch<ProjectDto>(`/projects/${encodeURIComponent(id)}`);
  },

  updateProject(id: string, input: UpdateProjectInput): Promise<ProjectDto> {
    return apiFetch<ProjectDto>(`/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: input,
    });
  },

  deleteProject(id: string): Promise<MessageResponseDto> {
    return apiFetch<MessageResponseDto>(`/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
};
