import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class SelectRepositoryBodyDto {
  @ApiProperty({ type: String, example: '12345678' })
  installationId!: string;

  @ApiProperty({ type: String, example: '987654321' })
  githubRepoId!: string;

  @ApiPropertyOptional({ type: String, example: 'main' })
  branch?: string;
}

export class UpdateBranchBodyDto {
  @ApiProperty({ type: String, example: 'main' })
  branch!: string;
}

export class GitHubIntegrationStatusDocDto {
  @ApiProperty({ type: Boolean })
  configured!: boolean;

  @ApiProperty({ type: [String] })
  missing!: string[];

  @ApiProperty({ type: String })
  callbackUrl!: string;

  @ApiProperty({ type: Boolean })
  userConnected!: boolean;

  @ApiPropertyOptional({ type: String, nullable: true })
  githubLogin!: string | null;
}

export class GitHubAuthorizeDocDto {
  @ApiProperty({ type: String })
  authorizeUrl!: string;
}

export class GitHubRepositorySummaryDocDto {
  @ApiProperty({ type: String })
  installationId!: string;

  @ApiProperty({ type: String })
  githubRepoId!: string;

  @ApiProperty({ type: String })
  ownerLogin!: string;

  @ApiProperty({ type: String })
  repoName!: string;

  @ApiProperty({ type: String })
  fullName!: string;

  @ApiProperty({ type: String })
  htmlUrl!: string;

  @ApiProperty({ type: Boolean })
  isPrivate!: boolean;

  @ApiProperty({ type: String })
  defaultBranch!: string;
}

export class GitHubRepositoryListDocDto {
  @ApiProperty({ type: () => [GitHubRepositorySummaryDocDto] })
  repositories!: GitHubRepositorySummaryDocDto[];
}

export class GitHubBranchDocDto {
  @ApiProperty({ type: String })
  name!: string;

  @ApiProperty({ type: String })
  commitSha!: string;

  @ApiProperty({ type: Boolean })
  protected!: boolean;
}

export class GitHubBranchListDocDto {
  @ApiProperty({ type: () => [GitHubBranchDocDto] })
  branches!: GitHubBranchDocDto[];
}

export class ProjectRepositoryDocDto {
  @ApiProperty({ type: String })
  id!: string;

  @ApiProperty({ type: String })
  projectId!: string;

  @ApiProperty({ type: String })
  installationId!: string;

  @ApiProperty({ type: String })
  githubRepoId!: string;

  @ApiProperty({ type: String })
  ownerLogin!: string;

  @ApiProperty({ type: String })
  repoName!: string;

  @ApiProperty({ type: String })
  fullName!: string;

  @ApiProperty({ type: String })
  htmlUrl!: string;

  @ApiProperty({ type: Boolean })
  isPrivate!: boolean;

  @ApiProperty({ type: String })
  defaultBranch!: string;

  @ApiProperty({ type: String })
  selectedBranch!: string;

  @ApiProperty({ type: String })
  resolvedCommitSha!: string;

  @ApiProperty({ type: String })
  shaResolvedAt!: string;

  @ApiProperty({ type: String })
  updatedAt!: string;
}
