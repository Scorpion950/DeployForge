import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import type { RequestWithAuth } from './auth.types';

@Injectable()
export class OperatorGuard implements CanActivate {
  constructor(@Inject(AuthService) private readonly authService: AuthService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithAuth>();
    const user = request.currentUser;
    if (!user || !this.authService.isUserOperator(user)) {
      throw new ForbiddenException({
        code: 'OPERATOR_ACCESS_REQUIRED',
        message: 'Platform administrator or configured operator authorization is required.',
      });
    }
    return true;
  }
}
