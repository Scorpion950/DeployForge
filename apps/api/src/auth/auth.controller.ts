import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { SkipThrottle, ThrottlerGuard } from '@nestjs/throttler';
import { AuditActorType, AuditDecision, AuditOutcome } from '@deployforge/database';
import type { Response } from 'express';
import { AuditService } from '../audit/audit.service';
import {
  type AuthSessionResponseDto,
  type CsrfResponseDto,
  type LoginInput,
  LoginSchema,
  type MessageResponseDto,
  type SignupInput,
  SignupSchema,
} from '@deployforge/contracts';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { loadAppConfig } from '../config/app-config';
import {
  AuthSessionDocDto,
  CsrfDocDto,
  LoginBodyDto,
  SignupBodyDto,
} from './auth.dtos';
import { AuthService } from './auth.service';
import type { RequestWithAuth } from './auth.types';
import { CsrfGuard } from './csrf.guard';
import { SessionAuthGuard } from './session.guard';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  @Get('csrf')
  @SkipThrottle()
  @ApiOperation({ summary: 'Issue a CSRF token cookie for pre-authentication requests' })
  @ApiOkResponse({ type: CsrfDocDto })
  getCsrf(@Req() request: RequestWithAuth, @Res({ passthrough: true }) response: Response): CsrfResponseDto {
    const config = loadAppConfig();
    const existingCookie = request.cookies?.[config.csrfCookieName] as string | undefined;
    const csrfToken =
      typeof existingCookie === 'string' && existingCookie.length >= 16
        ? existingCookie
        : this.authService.generateOpaqueToken();

    response.cookie(config.csrfCookieName, csrfToken, {
      httpOnly: false,
      sameSite: 'lax',
      secure: config.cookieSecure,
      path: '/',
    });

    return { csrfToken, csrfCookieName: config.csrfCookieName };
  }

  @Post('signup')
  @UseGuards(ThrottlerGuard, CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new developer account and start an authenticated session' })
  @ApiBody({ type: SignupBodyDto })
  @ApiCreatedResponse({ type: AuthSessionDocDto })
  @ApiBadRequestResponse({ description: 'Invalid signup payload' })
  @ApiConflictResponse({ description: 'Email already registered' })
  @ApiForbiddenResponse({ description: 'Missing or invalid CSRF token' })
  @ApiTooManyRequestsResponse({ description: 'Too many authentication attempts' })
  async signup(
    @Body(new ZodValidationPipe(SignupSchema)) body: SignupInput,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthSessionResponseDto> {
    const result = await this.authService.signup(body);
    this.setAuthCookies(
      response,
      result.rawSessionToken,
      result.response.csrfToken,
      new Date(result.response.expiresAt),
    );
    await this.auditService.record({
      actorUserId: result.response.user.id,
      actorType: AuditActorType.USER,
      actorLabel: result.response.user.email,
      action: 'AUTH_SIGNUP',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: 'New developer account created and signed in.',
      correlationId: result.response.user.id,
    });
    return {
      ...result.response,
      csrfCookieName: loadAppConfig().csrfCookieName,
    };
  }

  @Post('login')
  @UseGuards(ThrottlerGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign in with email and password' })
  @ApiBody({ type: LoginBodyDto })
  @ApiOkResponse({ type: AuthSessionDocDto })
  @ApiBadRequestResponse({ description: 'Invalid login payload' })
  @ApiUnauthorizedResponse({ description: 'Invalid email or password' })
  @ApiForbiddenResponse({ description: 'Missing or invalid CSRF token' })
  @ApiTooManyRequestsResponse({ description: 'Too many authentication attempts' })
  async login(
    @Body(new ZodValidationPipe(LoginSchema)) body: LoginInput,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthSessionResponseDto> {
    try {
      const result = await this.authService.login(body);
      this.setAuthCookies(
        response,
        result.rawSessionToken,
        result.response.csrfToken,
        new Date(result.response.expiresAt),
      );
      await this.auditService.record({
        actorUserId: result.response.user.id,
        actorType: result.response.user.isOperator ? AuditActorType.OPERATOR : AuditActorType.USER,
        actorLabel: result.response.user.email,
        action: 'AUTH_LOGIN',
        decision: AuditDecision.ALLOW,
        outcome: AuditOutcome.SUCCEEDED,
        summary: 'Account signed in successfully.',
        correlationId: result.response.user.id,
      });
      return {
        ...result.response,
        csrfCookieName: loadAppConfig().csrfCookieName,
      };
    } catch (err) {
      await this.auditService.record({
        actorType: AuditActorType.USER,
        actorLabel: body.email.trim().toLowerCase().slice(0, 80) || 'unknown',
        action: 'AUTH_LOGIN_FAILED',
        decision: AuditDecision.DENY,
        outcome: AuditOutcome.FAILED,
        reasonCode: 'INVALID_CREDENTIALS',
        summary: 'Sign-in rejected due to invalid credentials.',
        correlationId: 'auth-login-failed',
      });
      throw err;
    }
  }

  @Get('session')
  @SkipThrottle()
  @UseGuards(SessionAuthGuard)
  @ApiOperation({ summary: 'Look up the current authenticated session and user' })
  @ApiOkResponse({ type: AuthSessionDocDto })
  @ApiUnauthorizedResponse({ description: 'Missing, invalid, expired, or revoked session' })
  getSession(
    @Req() request: RequestWithAuth,
    @Res({ passthrough: true }) response: Response,
  ): AuthSessionResponseDto {
    const config = loadAppConfig();
    const user = request.currentUser!;
    const session = request.currentSession!;

    response.cookie(config.csrfCookieName, session.csrfToken, {
      httpOnly: false,
      sameSite: 'lax',
      secure: config.cookieSecure,
      path: '/',
      expires: session.expiresAt,
    });

    return {
      user: this.authService.toUserDto(user),
      csrfToken: session.csrfToken,
      csrfCookieName: config.csrfCookieName,
      expiresAt: session.expiresAt.toISOString(),
    };
  }

  @Post('logout')
  @UseGuards(ThrottlerGuard, SessionAuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke the current session and clear session cookies' })
  @ApiOkResponse({ description: 'Signed out successfully' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  async logout(
    @Req() request: RequestWithAuth,
    @Res({ passthrough: true }) response: Response,
  ): Promise<MessageResponseDto> {
    const config = loadAppConfig();
    await this.authService.revokeSession(request.currentSession!.id);
    await this.auditService.record({
      actorUserId: request.currentUser!.id,
      actorType: this.authService.isUserOperator(request.currentUser!)
        ? AuditActorType.OPERATOR
        : AuditActorType.USER,
      actorLabel: request.currentUser!.email,
      action: 'AUTH_LOGOUT',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: 'Session signed out and revoked.',
      correlationId: request.currentSession!.id,
    });

    response.clearCookie(config.sessionCookieName, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure,
      path: '/',
    });
    response.clearCookie(config.csrfCookieName, {
      httpOnly: false,
      sameSite: 'lax',
      secure: config.cookieSecure,
      path: '/',
    });

    return { message: 'Signed out successfully.' };
  }

  private setAuthCookies(
    response: Response,
    rawSessionToken: string,
    csrfToken: string,
    expiresAt: Date,
  ): void {
    const config = loadAppConfig();
    response.cookie(config.sessionCookieName, rawSessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure,
      path: '/',
      expires: expiresAt,
    });
    response.cookie(config.csrfCookieName, csrfToken, {
      httpOnly: false,
      sameSite: 'lax',
      secure: config.cookieSecure,
      path: '/',
      expires: expiresAt,
    });
  }
}

// Reference DTO classes to keep Swagger schema metadata visible without changing runtime logic.
export const AUTH_SWAGGER_DTOS = [SignupBodyDto, LoginBodyDto];
