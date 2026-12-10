import type { Role } from './constants.js';

export interface UserDto {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionResponseDto {
  user: UserDto;
  csrfToken: string;
  expiresAt: string;
}

export interface CsrfResponseDto {
  csrfToken: string;
}

export interface MessageResponseDto {
  message: string;
}

export interface ProjectDto {
  id: string;
  ownerId: string;
  name: string;
  slug: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectListResponseDto {
  projects: ProjectDto[];
}

export interface ApiFieldErrorDto {
  field: string;
  message: string;
}

export interface ApiErrorResponseDto {
  statusCode: number;
  code: string;
  message: string;
  errors?: ApiFieldErrorDto[];
  timestamp: string;
  path: string;
}

export interface HealthLiveResponseDto {
  status: 'ok';
  service: string;
  timestamp: string;
}

export interface HealthReadyResponseDto {
  status: 'ready' | 'not_ready';
  service: string;
  timestamp: string;
  checks: {
    postgres: 'up' | 'down';
    redis: 'up' | 'down';
    queue: 'up' | 'down';
  };
}
