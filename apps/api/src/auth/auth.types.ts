import type { Request } from 'express';
import type { Role } from '@deployforge/contracts';

export interface AuthenticatedUser {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthenticatedSession {
  id: string;
  csrfToken: string;
  expiresAt: Date;
}

export interface RequestWithAuth extends Request {
  currentUser?: AuthenticatedUser;
  currentSession?: AuthenticatedSession;
}
