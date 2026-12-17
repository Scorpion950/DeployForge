-- AlterEnum (committed separately before partial unique index references in 0009)
ALTER TYPE "DeploymentRunStatus" ADD VALUE IF NOT EXISTS 'STARTING';
ALTER TYPE "DeploymentRunStatus" ADD VALUE IF NOT EXISTS 'HEALTH_CHECKING';
ALTER TYPE "DeploymentRunStatus" ADD VALUE IF NOT EXISTS 'ROUTING';
ALTER TYPE "DeploymentRunStatus" ADD VALUE IF NOT EXISTS 'RUNNING';

-- CreateEnum
CREATE TYPE "AppRuntimeState" AS ENUM (
  'NOT_DEPLOYED',
  'DEPLOYING',
  'STARTING',
  'HEALTH_CHECKING',
  'ROUTING',
  'RUNNING',
  'STOPPED',
  'UNHEALTHY',
  'FAILED',
  'REMOVED'
);

-- CreateEnum
CREATE TYPE "RuntimeDesiredState" AS ENUM ('RUNNING', 'STOPPED', 'REMOVED');

-- CreateEnum
CREATE TYPE "RuntimeOperationType" AS ENUM ('DEPLOY', 'START', 'STOP', 'RESTART', 'REDEPLOY', 'REMOVE');

-- CreateEnum
CREATE TYPE "RuntimeOperationStatus" AS ENUM ('QUEUED', 'IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT');

-- CreateEnum
CREATE TYPE "RuntimeHealthStatus" AS ENUM ('UNKNOWN', 'HEALTHY', 'UNHEALTHY');
