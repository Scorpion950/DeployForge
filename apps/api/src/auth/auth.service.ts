import * as crypto from 'node:crypto';
import * as argon2 from 'argon2';
import {
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, Role, type User } from '@deployforge/database';
import {
  type AuthSessionResponseDto,
  type LoginInput,
  normalizeEmail,
  type SignupInput,
  type UpdateAccountInput,
  type UserDto,
} from '@deployforge/contracts';
import { PrismaService } from '../prisma/prisma.service';
import { loadAppConfig } from '../config/app-config';
import type { AuthenticatedSession, AuthenticatedUser } from './auth.types';

// Precomputed dummy Argon2id hash so failed logins for unknown emails still run Argon2 verification.
const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$YWFhYWFhYWFhYWFhYWFhYQ$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

@Injectable()
export class AuthService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  isUserOperator(user: Pick<User, 'role' | 'email'>): boolean {
    if (user.role === Role.ADMINISTRATOR) {
      return true;
    }
    const config = loadAppConfig();
    return config.infra.operatorEmails.includes(normalizeEmail(user.email));
  }

  toUserDto(user: Pick<User, 'id' | 'email' | 'displayName' | 'role' | 'createdAt' | 'updatedAt'>): UserDto {
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      isOperator: this.isUserOperator(user),
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
    };
  }

  generateOpaqueToken(): string {
    return crypto.randomBytes(32).toString('base64url');
  }

  hashSessionToken(rawToken: string): string {
    const config = loadAppConfig();
    return crypto.createHmac('sha256', config.sessionSecret).update(rawToken).digest('hex');
  }

  async hashPassword(password: string): Promise<string> {
    return argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });
  }

  async verifyPassword(hash: string, password: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  }

  async signup(input: SignupInput): Promise<{
    rawSessionToken: string;
    response: AuthSessionResponseDto;
  }> {
    const email = normalizeEmail(input.email);
    const displayName = input.displayName.trim();
    const passwordHash = await this.hashPassword(input.password);

    let user: User;
    try {
      user = await this.prisma.user.create({
        data: {
          email,
          displayName,
          passwordHash,
          role: Role.DEVELOPER,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'EMAIL_ALREADY_EXISTS',
          message: 'An account with that email address already exists.',
        });
      }
      throw error;
    }

    const session = await this.createSessionForUser(user.id);
    return {
      rawSessionToken: session.rawSessionToken,
      response: {
        user: this.toUserDto(user),
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt.toISOString(),
      },
    };
  }

  async login(input: LoginInput): Promise<{
    rawSessionToken: string;
    response: AuthSessionResponseDto;
  }> {
    const email = normalizeEmail(input.email);
    const user = await this.prisma.user.findUnique({ where: { email } });

    if (!user) {
      await this.verifyPassword(DUMMY_ARGON2_HASH, input.password);
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      });
    }

    const valid = await this.verifyPassword(user.passwordHash, input.password);
    if (!valid) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password.',
      });
    }

    const session = await this.createSessionForUser(user.id);
    return {
      rawSessionToken: session.rawSessionToken,
      response: {
        user: this.toUserDto(user),
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt.toISOString(),
      },
    };
  }

  async createSessionForUser(userId: string): Promise<{
    id: string;
    rawSessionToken: string;
    csrfToken: string;
    expiresAt: Date;
  }> {
    const config = loadAppConfig();
    const rawSessionToken = this.generateOpaqueToken();
    const tokenDigest = this.hashSessionToken(rawSessionToken);
    const csrfToken = this.generateOpaqueToken();
    const expiresAt = new Date(Date.now() + config.sessionTtlHours * 60 * 60 * 1000);

    const created = await this.prisma.session.create({
      data: {
        tokenDigest,
        csrfToken,
        userId,
        expiresAt,
      },
    });

    return {
      id: created.id,
      rawSessionToken,
      csrfToken,
      expiresAt: created.expiresAt,
    };
  }

  async validateSessionToken(rawSessionToken: string): Promise<{
    user: AuthenticatedUser;
    session: AuthenticatedSession;
  }> {
    const tokenDigest = this.hashSessionToken(rawSessionToken);
    const record = await this.prisma.session.findUnique({
      where: { tokenDigest },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            displayName: true,
            role: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    });

    if (!record) {
      throw new UnauthorizedException({
        code: 'SESSION_INVALID',
        message: 'Your session is invalid. Please sign in again.',
      });
    }

    if (record.revokedAt !== null) {
      throw new UnauthorizedException({
        code: 'SESSION_REVOKED',
        message: 'Your session has been signed out. Please sign in again.',
      });
    }

    if (record.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException({
        code: 'SESSION_EXPIRED',
        message: 'Your session has expired. Please sign in again.',
      });
    }

    return {
      user: record.user,
      session: {
        id: record.id,
        csrfToken: record.csrfToken,
        expiresAt: record.expiresAt,
      },
    };
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async updateDisplayName(userId: string, input: UpdateAccountInput): Promise<UserDto> {
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { displayName: input.displayName.trim() },
      select: {
        id: true,
        email: true,
        displayName: true,
        role: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return this.toUserDto(updated);
  }
}
