import {
  Body,
  Controller,
  Inject,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  type UpdateAccountInput,
  UpdateAccountSchema,
  type UserDto,
} from '@deployforge/contracts';
import { AuditActorType, AuditDecision, AuditOutcome } from '@deployforge/database';
import { AuditService } from '../audit/audit.service';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import { UpdateAccountBodyDto, UserResponseDto } from './auth.dtos';
import { AuthService } from './auth.service';
import type { RequestWithAuth } from './auth.types';
import { CsrfGuard } from './csrf.guard';
import { SessionAuthGuard } from './session.guard';

@ApiTags('Account')
@Controller('account')
@UseGuards(SessionAuthGuard)
export class AccountController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(AuditService) private readonly auditService: AuditService,
  ) {}

  @Patch()
  @UseGuards(CsrfGuard)
  @ApiOperation({ summary: 'Update the signed-in user display name' })
  @ApiBody({ type: UpdateAccountBodyDto })
  @ApiOkResponse({ type: UserResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid display name' })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({ description: 'Invalid or missing CSRF token' })
  async updateAccount(
    @Req() request: RequestWithAuth,
    @Body(new ZodValidationPipe(UpdateAccountSchema)) body: UpdateAccountInput,
  ): Promise<UserDto> {
    const updated = await this.authService.updateDisplayName(request.currentUser!.id, body);
    await this.auditService.record({
      actorUserId: updated.id,
      actorType: updated.isOperator ? AuditActorType.OPERATOR : AuditActorType.USER,
      actorLabel: updated.email,
      action: 'ACCOUNT_UPDATED',
      decision: AuditDecision.ALLOW,
      outcome: AuditOutcome.SUCCEEDED,
      summary: 'Updated account display name.',
      correlationId: updated.id,
    });
    return updated;
  }
}
