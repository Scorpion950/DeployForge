import { useEffect, useState, type FormEvent } from 'react';
import {
  APP_FRAMEWORK_VALUES,
  type AppFramework,
  DEPLOY_TARGET_VALUES,
  type DeployTarget,
  type ProjectVariableDto,
  SaveAppConfigSchema,
  UpsertVariableSchema,
} from '@deployforge/contracts';
import { ApiClientError } from '../../lib/api';
import {
  useDeleteVariableMutation,
  useProjectConfigQuery,
  useSaveProjectConfigMutation,
  useUpsertVariableMutation,
} from '../../lib/queries';
import {
  Alert,
  Badge,
  Button,
  Card,
  InputField,
  PasswordField,
} from '../ui/Primitives';

const FRAMEWORK_LABELS: Record<AppFramework, string> = {
  REACT_VITE: 'React / Vite (Static build)',
  NODE_SERVICE: 'Node.js service (Express / NestJS)',
  DOCKERFILE: 'Trusted Dockerfile',
};

interface AppConfigPanelProps {
  projectId: string;
  target: DeployTarget;
  onTargetChange: (target: DeployTarget) => void;
}

export function AppConfigPanel({
  projectId,
  target,
  onTargetChange,
}: AppConfigPanelProps) {
  const configQuery = useProjectConfigQuery(projectId, target, true);
  const saveConfigMutation = useSaveProjectConfigMutation(projectId, target);
  const upsertVarMutation = useUpsertVariableMutation(projectId, target);
  const deleteVarMutation = useDeleteVariableMutation(projectId, target);

  const [framework, setFramework] = useState<AppFramework>('NODE_SERVICE');
  const [repoRoot, setRepoRoot] = useState('.');
  const [buildCommand, setBuildCommand] = useState('npm run build');
  const [outputDirectory, setOutputDirectory] = useState('dist');
  const [startCommand, setStartCommand] = useState('npm start');
  const [containerPort, setContainerPort] = useState('3000');
  const [dockerfilePath, setDockerfilePath] = useState('Dockerfile');
  const [healthCheckPath, setHealthCheckPath] = useState('/health');

  const [configErrors, setConfigErrors] = useState<Record<string, string>>({});
  const [configFormError, setConfigFormError] = useState<string | null>(null);
  const [configSavedMsg, setConfigSavedMsg] = useState<string | null>(null);

  const [varKey, setVarKey] = useState('');
  const [varValue, setVarValue] = useState('');
  const [varIsSecret, setVarIsSecret] = useState(false);
  const [varErrors, setVarErrors] = useState<Record<string, string>>({});
  const [varFormError, setVarFormError] = useState<string | null>(null);
  const [varSavedMsg, setVarSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    setConfigErrors({});
    setConfigFormError(null);
    setConfigSavedMsg(null);
    setVarErrors({});
    setVarFormError(null);
    setVarSavedMsg(null);
  }, [projectId, target]);

  useEffect(() => {
    const saved = configQuery.data?.config;
    if (saved) {
      setFramework(saved.framework);
      setRepoRoot(saved.repoRoot);
      setBuildCommand(saved.buildCommand ?? '');
      setOutputDirectory(saved.outputDirectory ?? 'dist');
      setStartCommand(saved.startCommand ?? 'npm start');
      setContainerPort(saved.containerPort ? String(saved.containerPort) : '3000');
      setDockerfilePath(saved.dockerfilePath ?? 'Dockerfile');
      setHealthCheckPath(saved.healthCheckPath ?? '/health');
    } else {
      setFramework('NODE_SERVICE');
      setRepoRoot('.');
      setBuildCommand('npm run build');
      setOutputDirectory('dist');
      setStartCommand('npm start');
      setContainerPort('3000');
      setDockerfilePath('Dockerfile');
      setHealthCheckPath('/health');
    }
  }, [configQuery.data?.config, target]);

  async function handleSaveConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setConfigErrors({});
    setConfigFormError(null);
    setConfigSavedMsg(null);

    const portNumber = Number(containerPort);
    const candidate =
      framework === 'REACT_VITE'
        ? {
            target,
            framework,
            repoRoot,
            buildCommand,
            outputDirectory,
          }
        : framework === 'NODE_SERVICE'
          ? {
              target,
              framework,
              repoRoot,
              buildCommand: buildCommand.trim() === '' ? null : buildCommand,
              startCommand,
              containerPort: Number.isNaN(portNumber) ? -1 : portNumber,
              healthCheckPath,
            }
          : {
              target,
              framework,
              repoRoot,
              dockerfilePath,
              containerPort: Number.isNaN(portNumber) ? -1 : portNumber,
              healthCheckPath: healthCheckPath.trim() === '' ? null : healthCheckPath,
            };

    const parsed = SaveAppConfigSchema.safeParse(candidate);
    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] || 'form');
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setConfigErrors(nextErrors);
      setConfigFormError(parsed.error.issues[0]?.message || 'Check highlighted fields.');
      return;
    }

    try {
      const updated = await saveConfigMutation.mutateAsync(parsed.data);
      setConfigSavedMsg(
        `Saved ${updated.target} configuration (version ${updated.version}).`,
      );
    } catch (error) {
      if (error instanceof ApiClientError) {
        setConfigFormError(error.message);
        if (error.errors) {
          const serverErrors: Record<string, string> = {};
          for (const item of error.errors) {
            if (!serverErrors[item.field]) {
              serverErrors[item.field] = item.message;
            }
          }
          setConfigErrors(serverErrors);
        }
      } else {
        setConfigFormError('Unable to save configuration.');
      }
    }
  }

  async function handleSaveVariable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setVarErrors({});
    setVarFormError(null);
    setVarSavedMsg(null);

    const parsed = UpsertVariableSchema.safeParse({
      target,
      key: varKey,
      isSecret: varIsSecret,
      value: varValue,
    });

    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] || 'form');
        if (!nextErrors[field]) {
          nextErrors[field] = issue.message;
        }
      }
      setVarErrors(nextErrors);
      return;
    }

    try {
      const saved = await upsertVarMutation.mutateAsync(parsed.data);
      setVarKey('');
      setVarValue('');
      setVarIsSecret(false);
      setVarSavedMsg(
        `Saved ${saved.isSecret ? 'secret' : 'variable'} ${saved.key} (v${saved.version}).`,
      );
    } catch (error) {
      if (error instanceof ApiClientError) {
        setVarFormError(error.message);
      } else {
        setVarFormError('Unable to save environment variable.');
      }
    }
  }

  function handlePrepareReplaceVariable(item: ProjectVariableDto) {
    setVarKey(item.key);
    setVarIsSecret(item.isSecret);
    setVarValue(item.isSecret ? '' : (item.value ?? ''));
    setVarErrors({});
    setVarFormError(null);
    setVarSavedMsg(null);
  }

  async function handleDeleteVariable(key: string) {
    setVarFormError(null);
    setVarSavedMsg(null);
    try {
      await deleteVarMutation.mutateAsync(key);
    } catch (error) {
      setVarFormError(
        error instanceof Error ? error.message : 'Unable to delete variable.',
      );
    }
  }

  const savedConfig = configQuery.data?.config ?? null;
  const variables = configQuery.data?.variables ?? [];

  return (
    <Card className="p-6 space-y-6">
      <div className="flex flex-col gap-4 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold text-ink">
            2. Application configuration &amp; variables
          </h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            Save environment-scoped build/runtime metadata. Commands are stored only and are
            not executed in this brick.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Target environment"
          className="inline-flex rounded-token border border-border bg-surface-muted p-1 self-start"
        >
          {DEPLOY_TARGET_VALUES.map((item) => {
            const active = item === target;
            return (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onTargetChange(item)}
                className={`rounded-[calc(var(--df-radius-md)-2px)] px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                  active
                    ? 'bg-surface text-ink shadow-sm'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                {item}
              </button>
            );
          })}
        </div>
      </div>

      {configQuery.isLoading ? (
        <p className="text-sm text-ink-muted">Loading {target} configuration...</p>
      ) : configQuery.isError ? (
        <Alert
          title="Could not load configuration"
          message={
            configQuery.error instanceof Error
              ? configQuery.error.message
              : 'Unable to fetch environment configuration.'
          }
          action={
            <Button variant="secondary" onClick={() => void configQuery.refetch()}>
              Retry
            </Button>
          }
        />
      ) : (
        <>
          <form onSubmit={(event) => void handleSaveConfig(event)} noValidate className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">
                {target} build &amp; runtime settings
              </h3>
              {savedConfig ? (
                <Badge tone="accent">Saved · v{savedConfig.version}</Badge>
              ) : (
                <Badge>Not saved yet</Badge>
              )}
            </div>

            {configFormError ? <Alert message={configFormError} /> : null}
            {configSavedMsg ? <Alert tone="success" message={configSavedMsg} /> : null}

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="app-framework"
                  className="block text-sm font-medium text-ink"
                >
                  Application type
                </label>
                <select
                  id="app-framework"
                  name="framework"
                  value={framework}
                  onChange={(event) => {
                    setFramework(event.target.value as AppFramework);
                    setConfigErrors({});
                    setConfigFormError(null);
                  }}
                  className="block w-full rounded-token border border-border bg-surface px-3 py-2 text-sm text-ink hover:border-border-strong"
                >
                  {APP_FRAMEWORK_VALUES.map((fw) => (
                    <option key={fw} value={fw}>
                      {FRAMEWORK_LABELS[fw]}
                    </option>
                  ))}
                </select>
              </div>

              <InputField
                name="repoRoot"
                label="Repository root"
                type="text"
                placeholder="."
                hint='Use "." for the repository root or a relative subdirectory like "app".'
                value={repoRoot}
                onChange={(event) => setRepoRoot(event.target.value)}
                error={configErrors.repoRoot}
              />
            </div>

            {framework === 'REACT_VITE' ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <InputField
                  name="buildCommand"
                  label="Build command"
                  type="text"
                  placeholder="npm run build"
                  value={buildCommand}
                  onChange={(event) => setBuildCommand(event.target.value)}
                  error={configErrors.buildCommand}
                />
                <InputField
                  name="outputDirectory"
                  label="Static output directory"
                  type="text"
                  placeholder="dist"
                  value={outputDirectory}
                  onChange={(event) => setOutputDirectory(event.target.value)}
                  error={configErrors.outputDirectory}
                />
              </div>
            ) : framework === 'NODE_SERVICE' ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <InputField
                  name="buildCommand"
                  label="Build command (optional)"
                  type="text"
                  placeholder="npm run build"
                  value={buildCommand}
                  onChange={(event) => setBuildCommand(event.target.value)}
                  error={configErrors.buildCommand}
                />
                <InputField
                  name="startCommand"
                  label="Start command"
                  type="text"
                  placeholder="npm start"
                  value={startCommand}
                  onChange={(event) => setStartCommand(event.target.value)}
                  error={configErrors.startCommand}
                />
                <InputField
                  name="containerPort"
                  label="Container port"
                  type="number"
                  min={1}
                  max={65535}
                  value={containerPort}
                  onChange={(event) => setContainerPort(event.target.value)}
                  error={configErrors.containerPort}
                />
                <InputField
                  name="healthCheckPath"
                  label="Health-check path"
                  type="text"
                  placeholder="/health"
                  value={healthCheckPath}
                  onChange={(event) => setHealthCheckPath(event.target.value)}
                  error={configErrors.healthCheckPath}
                />
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-3">
                <InputField
                  name="dockerfilePath"
                  label="Dockerfile path"
                  type="text"
                  placeholder="Dockerfile"
                  value={dockerfilePath}
                  onChange={(event) => setDockerfilePath(event.target.value)}
                  error={configErrors.dockerfilePath}
                />
                <InputField
                  name="containerPort"
                  label="Container port"
                  type="number"
                  min={1}
                  max={65535}
                  value={containerPort}
                  onChange={(event) => setContainerPort(event.target.value)}
                  error={configErrors.containerPort}
                />
                <InputField
                  name="healthCheckPath"
                  label="Health-check path (optional)"
                  type="text"
                  placeholder="/health"
                  value={healthCheckPath}
                  onChange={(event) => setHealthCheckPath(event.target.value)}
                  error={configErrors.healthCheckPath}
                />
              </div>
            )}

            <div className="pt-1">
              <Button type="submit" disabled={saveConfigMutation.isPending}>
                {saveConfigMutation.isPending
                  ? 'Saving configuration...'
                  : `Save ${target} configuration`}
              </Button>
            </div>
          </form>

          <div className="border-t border-border pt-5 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-ink">
                {target} environment variables &amp; secrets
              </h3>
              <p className="text-xs text-ink-muted">
                Secret values are encrypted at rest and write-only after saving. Existing
                secrets are never sent back to the browser.
              </p>
            </div>

            {varFormError ? <Alert message={varFormError} /> : null}
            {varSavedMsg ? <Alert tone="success" message={varSavedMsg} /> : null}

            <form
              onSubmit={(event) => void handleSaveVariable(event)}
              noValidate
              className="rounded-token border border-border bg-surface-muted p-4 space-y-3"
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <InputField
                  name="variableKey"
                  label="Variable key"
                  type="text"
                  placeholder="API_KEY"
                  hint="Uppercase letters, digits, and underscores."
                  value={varKey}
                  onChange={(event) => setVarKey(event.target.value.toUpperCase())}
                  error={varErrors.key}
                />
                {varIsSecret ? (
                  <PasswordField
                    name="variableValue"
                    label="Secret value (write-only)"
                    autoComplete="off"
                    placeholder="Enter new secret value"
                    value={varValue}
                    onChange={(event) => setVarValue(event.target.value)}
                    error={varErrors.value}
                  />
                ) : (
                  <InputField
                    name="variableValue"
                    label="Value"
                    type="text"
                    placeholder="https://api.example.com"
                    value={varValue}
                    onChange={(event) => setVarValue(event.target.value)}
                    error={varErrors.value}
                  />
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-sm text-ink cursor-pointer">
                  <input
                    type="checkbox"
                    checked={varIsSecret}
                    onChange={(event) => setVarIsSecret(event.target.checked)}
                    className="h-4 w-4 rounded border-border text-accent"
                  />
                  <span>Encrypt as write-only secret</span>
                </label>

                <Button
                  type="submit"
                  variant="secondary"
                  disabled={upsertVarMutation.isPending}
                >
                  {upsertVarMutation.isPending ? 'Saving...' : 'Save variable'}
                </Button>
              </div>
            </form>

            {variables.length === 0 ? (
              <p className="text-sm text-ink-muted">
                No variables saved for the {target} target yet.
              </p>
            ) : (
              <ul
                aria-label={`${target} environment variables`}
                className="divide-y divide-border rounded-token border border-border bg-surface"
              >
                {variables.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-col gap-2 px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-semibold text-ink">
                          {item.key}
                        </span>
                        <Badge tone={item.isSecret ? 'accent' : 'neutral'}>
                          {item.isSecret ? 'Secret' : 'Plain'}
                        </Badge>
                        <span className="font-mono text-xs tabular-nums text-ink-muted">
                          v{item.version}
                        </span>
                      </div>
                      <p className="truncate font-mono text-xs text-ink-secondary">
                        {item.isSecret ? item.maskedValue : item.value}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <Button
                        variant="ghost"
                        onClick={() => handlePrepareReplaceVariable(item)}
                      >
                        Replace
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={deleteVarMutation.isPending}
                        onClick={() => void handleDeleteVariable(item.key)}
                      >
                        Delete
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </Card>
  );
}
