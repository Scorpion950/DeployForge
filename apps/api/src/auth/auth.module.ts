import { Global, Module } from '@nestjs/common';
import { AccountController } from './account.controller';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CsrfGuard } from './csrf.guard';
import { OperatorGuard } from './operator.guard';
import { SessionAuthGuard } from './session.guard';

@Global()
@Module({
  controllers: [AuthController, AccountController],
  providers: [AuthService, SessionAuthGuard, CsrfGuard, OperatorGuard],
  exports: [AuthService, SessionAuthGuard, CsrfGuard, OperatorGuard],
})
export class AuthModule {}
