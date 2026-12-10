import { z } from 'zod';

export const DisplayNameSchema = z
  .string({ required_error: 'Display name is required.' })
  .trim()
  .min(2, 'Display name must be at least 2 characters.')
  .max(80, 'Display name must be 80 characters or fewer.');

export const EmailSchema = z
  .string({ required_error: 'Email address is required.' })
  .trim()
  .toLowerCase()
  .email('Enter a valid email address.')
  .max(254, 'Email address must be 254 characters or fewer.');

export const PasswordSchema = z
  .string({ required_error: 'Password is required.' })
  .min(8, 'Password must be at least 8 characters.')
  .max(128, 'Password must be 128 characters or fewer.');

export const SignupSchema = z
  .object({
    displayName: DisplayNameSchema,
    email: EmailSchema,
    password: PasswordSchema,
  })
  .strict();

export const LoginSchema = z
  .object({
    email: EmailSchema,
    password: z
      .string({ required_error: 'Password is required.' })
      .min(1, 'Password is required.')
      .max(128, 'Password must be 128 characters or fewer.'),
  })
  .strict();

export const UpdateAccountSchema = z
  .object({
    displayName: DisplayNameSchema,
  })
  .strict();

export const ProjectNameSchema = z
  .string({ required_error: 'Project name is required.' })
  .trim()
  .min(2, 'Project name must be at least 2 characters.')
  .max(80, 'Project name must be 80 characters or fewer.');

export const ProjectDescriptionSchema = z
  .string()
  .trim()
  .max(1000, 'Description must be 1000 characters or fewer.');

export const CreateProjectSchema = z
  .object({
    name: ProjectNameSchema,
    description: ProjectDescriptionSchema.optional().default(''),
  })
  .strict();

export const UpdateProjectSchema = z
  .object({
    name: ProjectNameSchema.optional(),
    description: ProjectDescriptionSchema.optional(),
  })
  .strict()
  .refine(
    (value) => value.name !== undefined || value.description !== undefined,
    { message: 'Provide at least one field to update.' },
  );

export type SignupInput = z.infer<typeof SignupSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
export type UpdateAccountInput = z.infer<typeof UpdateAccountSchema>;
export type CreateProjectInput = z.infer<typeof CreateProjectSchema>;
export type UpdateProjectInput = z.infer<typeof UpdateProjectSchema>;
