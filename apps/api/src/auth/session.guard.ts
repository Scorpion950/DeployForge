import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import type { RequestWithAuth } from './auth.types';
import { loadAppConfig } from '../config/app-config';

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(@Inject(AuthService) private readonly authService: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAuth>();
    const config = loadAppConfig();
    const rawToken = request.cookies?.[config.sessionCookieName] as string | undefined;

    if (!rawToken || typeof rawToken !== 'string') {
      throw new UnauthorizedException({
        code: 'SESSION_MISSING',
        message: 'Authentication is required.',
      });
    }

    const { user, session } = await this.authService.validateSessionToken(rawToken);
    request.currentUser = user;
    request.currentSession = session;
    return true;
  }
}
