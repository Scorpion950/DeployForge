import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  APP_FRAMEWORK_VALUES,
  type AppFramework,
  type ApplicationConfigDto,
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
  Skeleton,
} from '../ui/Primitives';
import { SegmentedControl } from '../ui/Tabs';
import { useToast } from '../ui/Toast';

const FRAMEWORK_LABELS: Record<AppFramework, string> = {
  REACT_VITE: 'React / Vite (Static build)',
  NODE_SERVICE: 'Node.js service (Express / NestJS)',
  DOCKERFILE: 'Trusted Dockerfile',
};

const TARGET_OPTIONS: ReadonlyArray<{ id: DeployTarget; label: DeployTarget }> =
  DEPLOY_TARGET_VALUES.map((t) => ({ id: t, label: t }));

export interface AppConfigFormDraft {
  framework: AppFramework;
  repoRoot: string;
  buildCommand: string;
  outputDirectory: string;
  startCommand: string;
  containerPort: string;
  dockerfilePath: string;
  healthCheckPath: string;
  dirty: boolean;
}

export interface VariableFormDraft {
  key: string;
  value: string;
  isSecret: boolean;
}

export function createConfigDraftFromSaved(
  saved: ApplicationConfigDto | null | undefined,
): AppConfigFormDraft {
  if (saved) {
    return {
      framework: saved.framework,
      repoRoot: saved.repoRoot,
      buildCommand: saved.buildCommand ?? '',
      outputDirectory: saved.outputDirectory ?? 'dist',
      startCommand: saved.startCommand ?? 'npm start',
      containerPort: saved.containerPort ? String(saved.containerPort) : '3000',
      dockerfilePath: saved.dockerfilePath ?? 'Dockerfile',
      healthCheckPath: saved.healthCheckPath ?? '/health',
      dirty: false,
    };
  }
  return {
    framework: 'NODE_SERVICE',
    repoRoot: '.',
    buildCommand: 'npm run build',
    outputDirectory: 'dist',
    startCommand: 'npm start',
    containerPort: '3000',
    dockerfilePath: 'Dockerfile',
    healthCheckPath: '/health',
    dirty: false,
  };
}

export const EMPTY_VARIABLE_DRAFT: VariableFormDraft = {
  key: '',
  value: '',
  isSecret: false,
};

interface AppConfigPanelProps {
  projectId: string;
  target: DeployTarget;
  onTargetChange: (target: DeployTarget) => void;
  section?: 'config' | 'environment' | 'all';
  configDraft?: AppConfigFormDraft;
  onConfigDraftChange?: (target: DeployTarget, draft: AppConfigFormDraft) => void;
  varDraft?: VariableFormDraft;
  onVarDraftChange?: (target: DeployTarget, draft: VariableFormDraft) => void;
}

export function AppConfigPanel({
  projectId,
  target,
  onTargetChange,
  section = 'all',
  configDraft,
  onConfigDraftChange,
  varDraft,
  onVarDraftChange,
}: AppConfigPanelProps) {
  const { pushToast } = useToast();
  const showConfig = section === 'all' || section === 'config';
  const showEnvironment = section === 'all' || section === 'environment';
  const configQuery = useProjectConfigQuery(projectId, target, true);
  const saveConfigMutation = useSaveProjectConfigMutation(projectId, target);
  const upsertVarMutation = useUpsertVariableMutation(projectId, target);
  const deleteVarMutation = useDeleteVariableMutation(projectId, target);

  const [internalConfigDraft, setInternalConfigDraft] = useState<AppConfigFormDraft>(() =>
    createConfigDraftFromSaved(null),
  );
  const [internalVarDraft, setInternalVarDraft] = useState<VariableFormDraft>(
    EMPTY_VARIABLE_DRAFT,
  );

  const activeConfigDraft = configDraft ?? internalConfigDraft;
  const activeVarDraft = varDraft ?? internalVarDraft;

  function updateConfigDraft(patch: Partial<AppConfigFormDraft>, markDirty = true) {
    const next: AppConfigFormDraft = {
      ...activeConfigDraft,
      ...patch,
      dirty: markDirty ? true : (patch.dirty ?? activeConfigDraft.dirty),
    };
    if (onConfigDraftChange) {
      onConfigDraftChange(target, next);
    } else {
      setInternalConfigDraft(next);
    }
  }

  function updateVarDraft(patch: Partial<VariableFormDraft>) {
    const next: VariableFormDraft = { ...activeVarDraft, ...patch };
    if (onVarDraftChange) {
      onVarDraftChange(target, next);
    } else {
      setInternalVarDraft(next);
    }
  }

  const [configErrors, setConfigErrors] = useState<Record<string, string>>({});
  const [configFormError, setConfigFormError] = useState<string | null>(null);
  const [configSavedMsg, setConfigSavedMsg] = useState<string | null>(null);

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

  const isDirtyRef = useRef(activeConfigDraft.dirty);
  isDirtyRef.current = activeConfigDraft.dirty;
  const onConfigDraftChangeRef = useRef(onConfigDraftChange);
  onConfigDraftChangeRef.current = onConfigDraftChange;

  // Populate from saved server config only when there is no dirty unsaved draft
  useEffect(() => {
    if (configQuery.isLoading || isDirtyRef.current) {
      return;
    }
    const hydrated = createConfigDraftFromSaved(configQuery.data?.config);
    if (onConfigDraftChangeRef.current) {
      onConfigDraftChangeRef.current(target, hydrated);
    } else {
      setInternalConfigDraft(hydrated);
    }
  }, [configQuery.data?.config, configQuery.isLoading, target]);

  const {
    framework,
    repoRoot,
    buildCommand,
    outputDirectory,
    startCommand,
    containerPort,
    dockerfilePath,
    healthCheckPath,
    dirty,
  } = activeConfigDraft;

  const { key: varKey, value: varValue, isSecret: varIsSecret } = activeVarDraft;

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
      const clean = createConfigDraftFromSaved(updated);
      if (onConfigDraftChange) {
        onConfigDraftChange(target, clean);
      } else {
        setInternalConfigDraft(clean);
      }
      const msg = `Saved ${updated.target} configuration (version ${updated.version}).`;
      setConfigSavedMsg(msg);
      pushToast({ tone: 'success', message: msg });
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
      if (onVarDraftChange) {
        onVarDraftChange(target, EMPTY_VARIABLE_DRAFT);
      } else {
        setInternalVarDraft(EMPTY_VARIABLE_DRAFT);
      }
      const msg = `Saved ${saved.isSecret ? 'secret' : 'variable'} ${saved.key} (v${saved.version}).`;
      setVarSavedMsg(msg);
      pushToast({ tone: 'success', message: msg });
    } catch (error) {
      if (error instanceof ApiClientError) {
        setVarFormError(error.message);
      } else {
        setVarFormError('Unable to save environment variable.');
      }
    }
  }

  function handlePrepareReplaceVariable(item: ProjectVariableDto) {
    updateVarDraft({
      key: item.key,
      isSecret: item.isSecret,
      value: item.isSecret ? '' : (item.value ?? ''),
    });
    setVarErrors({});
    setVarFormError(null);
    setVarSavedMsg(null);
  }

  async function handleDeleteVariable(key: string) {
    setVarFormError(null);
    setVarSavedMsg(null);
    try {
      await deleteVarMutation.mutateAsync(key);
      pushToast({ tone: 'info', message: `Removed variable ${key}` });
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
            {section === 'config'
              ? 'Application build & runtime configuration'
              : section === 'environment'
                ? 'Environment variables & secrets'
                : 'Application configuration & variables'}
          </h2>
          <p className="mt-0.5 text-sm text-ink-muted">
            {section === 'environment'
              ? 'Target-scoped runtime variables. Secret values are encrypted at rest, write-only, and never injected into Docker image layers.'
              : 'Configure build commands, lockfile runtime behavior, and target-scoped settings for isolated execution.'}
          </p>
        </div>

        <div className="self-start">
          <SegmentedControl
            options={TARGET_OPTIONS}
            value={target}
            onChange={onTargetChange}
            ariaLabel="Target environment"
          />
        </div>
      </div>

      {configQuery.isLoading ? (
        <div className="space-y-4" role="status" aria-label={`Loading ${target} configuration`}>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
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
          {showConfig ? (
            <form onSubmit={(event) => void handleSaveConfig(event)} noValidate className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-ink">
                  {target} build &amp; runtime settings
                </h3>
                <div className="flex items-center gap-2">
                  {dirty ? <Badge tone="warning">Unsaved changes</Badge> : null}
                  {savedConfig ? (
                    <Badge tone="accent">Saved · v{savedConfig.version}</Badge>
                  ) : (
                    <Badge>Not saved yet</Badge>
                  )}
                </div>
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
                      updateConfigDraft({
                        framework: event.target.value as AppFramework,
                      });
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
                  onChange={(event) =>
                    updateConfigDraft({ repoRoot: event.target.value })
                  }
                  error={configErrors.repoRoot}
                />
              </div>

              {framework === 'REACT_VITE' ? (
                <div className="space-y-3">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <InputField
                      name="buildCommand"
                      label="Build command"
                      type="text"
                      placeholder="npm run build"
                      value={buildCommand}
                      onChange={(event) =>
                        updateConfigDraft({ buildCommand: event.target.value })
                      }
                      error={configErrors.buildCommand}
                    />
                    <InputField
                      name="outputDirectory"
                      label="Static output directory"
                      type="text"
                      placeholder="dist"
                      value={outputDirectory}
                      onChange={(event) =>
                        updateConfigDraft({ outputDirectory: event.target.value })
                      }
                      error={configErrors.outputDirectory}
                    />
                  </div>
                  <p className="text-xs text-ink-muted">
                    Static React/Vite builds compile only non-secret{' '}
                    <code className="font-mono">VITE_*</code> variables at build time; secret runtime
                    variables are not injected into browser bundles.
                  </p>
                </div>
              ) : framework === 'NODE_SERVICE' ? (
                <div className="grid gap-4 sm:grid-cols-2">
                  <InputField
                    name="buildCommand"
                    label="Build command (optional)"
                    type="text"
                    placeholder="npm run build"
                    value={buildCommand}
                    onChange={(event) =>
                      updateConfigDraft({ buildCommand: event.target.value })
                    }
                    error={configErrors.buildCommand}
                  />
                  <InputField
                    name="startCommand"
                    label="Start command"
                    type="text"
                    placeholder="npm start"
                    value={startCommand}
                    onChange={(event) =>
                      updateConfigDraft({ startCommand: event.target.value })
                    }
                    error={configErrors.startCommand}
                  />
                  <InputField
                    name="containerPort"
                    label="Container port"
                    type="number"
                    min={1}
                    max={65535}
                    value={containerPort}
                    onChange={(event) =>
                      updateConfigDraft({ containerPort: event.target.value })
                    }
                    error={configErrors.containerPort}
                  />
                  <InputField
                    name="healthCheckPath"
                    label="Health-check path"
                    type="text"
                    placeholder="/health"
                    value={healthCheckPath}
                    onChange={(event) =>
                      updateConfigDraft({ healthCheckPath: event.target.value })
                    }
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
                    onChange={(event) =>
                      updateConfigDraft({ dockerfilePath: event.target.value })
                    }
                    error={configErrors.dockerfilePath}
                  />
                  <InputField
                    name="containerPort"
                    label="Container port"
                    type="number"
                    min={1}
                    max={65535}
                    value={containerPort}
                    onChange={(event) =>
                      updateConfigDraft({ containerPort: event.target.value })
                    }
                    error={configErrors.containerPort}
                  />
                  <InputField
                    name="healthCheckPath"
                    label="Health-check path (optional)"
                    type="text"
                    placeholder="/health"
                    value={healthCheckPath}
                    onChange={(event) =>
                      updateConfigDraft({ healthCheckPath: event.target.value })
                    }
                    error={configErrors.healthCheckPath}
                  />
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Button type="submit" disabled={saveConfigMutation.isPending}>
                  {saveConfigMutation.isPending
                    ? 'Saving configuration...'
                    : `Save ${target} configuration`}
                </Button>
                {dirty ? (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      const reset = createConfigDraftFromSaved(savedConfig);
                      if (onConfigDraftChange) {
                        onConfigDraftChange(target, reset);
                      } else {
                        setInternalConfigDraft(reset);
                      }
                      setConfigErrors({});
                      setConfigFormError(null);
                    }}
                  >
                    Discard edits
                  </Button>
                ) : null}
              </div>
            </form>
          ) : null}

          {showEnvironment ? (
            <div className={showConfig ? 'border-t border-border pt-5 space-y-4' : 'space-y-4'}>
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
                className="rounded-token border border-border bg-bg-secondary p-4 space-y-3"
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <InputField
                    name="variableKey"
                    label="Variable key"
                    type="text"
                    placeholder="API_KEY"
                    hint="Uppercase letters, digits, and underscores."
                    value={varKey}
                    onChange={(event) =>
                      updateVarDraft({ key: event.target.value.toUpperCase() })
                    }
                    error={varErrors.key}
                  />
                  {varIsSecret ? (
                    <PasswordField
                      name="variableValue"
                      label="Secret value (write-only)"
                      autoComplete="off"
                      placeholder="Enter new secret value"
                      value={varValue}
                      onChange={(event) => updateVarDraft({ value: event.target.value })}
                      error={varErrors.value}
                    />
                  ) : (
                    <InputField
                      name="variableValue"
                      label="Value"
                      type="text"
                      placeholder="https://api.example.com"
                      value={varValue}
                      onChange={(event) => updateVarDraft({ value: event.target.value })}
                      error={varErrors.value}
                    />
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="inline-flex items-center gap-2 text-sm text-ink cursor-pointer">
                    <input
                      type="checkbox"
                      checked={varIsSecret}
                      onChange={(event) =>
                        updateVarDraft({ isSecret: event.target.checked })
                      }
                      className="h-4 w-4 rounded border-border accent-[var(--df-accent)]"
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
                  className="divide-y divide-border rounded-token border border-border bg-bg-secondary"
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
                          className="px-2.5 py-1 text-xs"
                          onClick={() => handlePrepareReplaceVariable(item)}
                        >
                          Replace
                        </Button>
                        <Button
                          variant="ghost"
                          className="px-2.5 py-1 text-xs text-danger hover:text-danger"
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
          ) : null}
        </>
      )}
    </Card>
  );
}
