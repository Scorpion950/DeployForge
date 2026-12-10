import { ApiProperty } from '@nestjs/swagger';

export class SignupBodyDto {
  @ApiProperty({ type: String, example: 'Asha Rao', minLength: 2, maxLength: 80 })
  displayName!: string;

  @ApiProperty({ type: String, example: 'asha@deployforge.local' })
  email!: string;

  @ApiProperty({ type: String, example: 'correct-horse-battery-staple', minLength: 8, maxLength: 128 })
  password!: string;
}

export class LoginBodyDto {
  @ApiProperty({ type: String, example: 'asha@deployforge.local' })
  email!: string;

  @ApiProperty({ type: String, example: 'correct-horse-battery-staple' })
  password!: string;
}

export class UpdateAccountBodyDto {
  @ApiProperty({ type: String, example: 'Asha R.', minLength: 2, maxLength: 80 })
  displayName!: string;
}

export class UserResponseDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: String })
  email!: string;

  @ApiProperty({ type: String })
  displayName!: string;

  @ApiProperty({ type: String, enum: ['ADMINISTRATOR', 'DEVELOPER'] })
  role!: 'ADMINISTRATOR' | 'DEVELOPER';

  @ApiProperty({ type: String })
  createdAt!: string;

  @ApiProperty({ type: String })
  updatedAt!: string;
}

export class AuthSessionDocDto {
  @ApiProperty({ type: () => UserResponseDto })
  user!: UserResponseDto;

  @ApiProperty({ type: String })
  csrfToken!: string;

  @ApiProperty({ type: String })
  expiresAt!: string;
}

export class CsrfDocDto {
  @ApiProperty({ type: String })
  csrfToken!: string;
}
