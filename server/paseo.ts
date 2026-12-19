import { ActionError, ArchivedProjectWorkspaceError, CanceledTurnError, RouteReviewError } from './errors.ts';
import { execFile, type ExecException } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  createPaseoApi,
  type PaseoAgentConfig,
  type PaseoAgentHandle,
  type PaseoApi,
  type PaseoProject,
  type PaseoWorkspace,
  type PaseoAgent,
} from '@getpaseo/client';
import { createHostClient } from '@getpaseo/client/node';
import type { ProgressTimelineItem, ProgressToolCalls } from '../shared/channel.ts';
import type { Catalog, Launch, Options, Route } from '../shared/model.ts';
import { collectToolCalls, describeProgressTimeline, describeToolProgress } from './tool-progress.ts';

const exec = promisify(execFile);
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
type Binding = { workspaceId: string; agentId: string };
type Page = Awaited<ReturnType<PaseoAgentHandle['timeline']['refetch']>>;
type InspectWorkspaceRecovery = ReturnType<typeof createHostClient>['inspectWorkspaceRecovery'];
export interface RunOptions {
  historyContext?: string;
  turnId?: string;
  projectWorkspaceId?: string;
  includeToolDetails?: boolean;
  includeTimeline?: boolean;
  onTurnKnown?(turnId: string): void;
  onProgress?(
    stage: '执行中' | '等待批准' | undefined,
    tools: string,
    toolCalls?: ProgressToolCalls,
    timeline?: ProgressTimelineItem[],
  ): Promise<void>;
  assertCurrent?(): void;
  beforeSubmit?(): void;
}
// Only fixed, actionable business messages may be relayed to IM. SDK and
// transport errors remain private and can be retried by the dispatcher.

const permissionReply = { text: '请在 Paseo 中处理权限请求。', permission: true };

async function listAll<T>(
  list: (cursor?: string) => Promise<{
    entries: T[];
    pageInfo: { nextCursor: string | null; hasMore: boolean };
  }>,
) {
  const entries: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await list(cursor);
    entries.push(...page.entries);
    cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return entries;
}

async function readProject(api: PaseoApi, id: string): Promise<PaseoProject> {
  const project = (await api.projects.list()).projects.find((row) => row.projectId === id);
  if (!project) throw new RouteReviewError('项目不可用，请在设置页重新选择。');
  return project;
}

async function checkProjectDirectory(directory: string) {
  try {
    if ((await stat(directory)).isDirectory()) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  throw new RouteReviewError('项目目录不可用，请在设置页重新选择。');
}

async function projectBranches(project: PaseoProject): Promise<string[]> {
  if (project.projectKind !== 'git') return [];
  const { stdout } = await exec(
    'git',
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'],
    { cwd: project.projectRootPath, timeout: 10_000, env: { ...process.env, LC_ALL: 'C' } },
  ).catch((error: ExecException) => {
    if (
      error.code === 128 &&
      /^fatal: not a git repository(?: \(or any of the parent directories\))?(?::|$)/.test(error.stderr ?? '')
    ) {
      throw new RouteReviewError('项目目录不再是 Git 仓库，请在设置页重新选择。');
    }
    throw error;
  });
  return stdout
    .trim()
    .split('\n')
    .filter((ref) => ref && !ref.endsWith('/HEAD'));
}

function requireWorkspace(workspace: PaseoWorkspace | null): PaseoWorkspace {
  if (!workspace || workspace.archivingAt || !workspace.workspaceDirectory) {
    throw new RouteReviewError('工作区不可用或已归档，请在设置页重新选择消息去向。');
  }
  return workspace;
}

async function readWorkspace(api: PaseoApi, id: string): Promise<PaseoWorkspace> {
  return requireWorkspace(await api.workspaces.ref(id).refresh());
}

async function findProjectWorkspace(
  workspace: ReturnType<PaseoApi['workspaces']['ref']>,
  inspect: InspectWorkspaceRecovery | undefined,
): Promise<PaseoWorkspace | null> {
  const current = await workspace.refresh();
  if (current?.archivingAt) throw new Error('项目工作区正在归档，等待确认。');
  if (current) return requireWorkspace(current);
  if (!inspect) return null;

  const recovery = await inspect(workspace.id);
  const unknown = '无法确认项目工作区状态，等待重试。';
  if (recovery.workspaceId !== workspace.id) throw new Error(unknown);
  if (recovery.kind === 'unavailable' && recovery.reason === 'workspace_not_found') return null;
  // These recovery states require an archived workspace, even if restoring it would fail.
  if (
    (recovery.kind === 'recoverable' && ['unarchive', 'restore'].includes(recovery.action)) ||
    (recovery.kind === 'unavailable' &&
      ['workspace_directory_missing', 'project_directory_missing', 'project_not_found'].includes(recovery.reason))
  ) {
    throw new ArchivedProjectWorkspaceError('项目工作区已归档。');
  }
  throw new Error(unknown);
}

function agentBinding(
  snapshot: PaseoAgent | undefined,
  agentId: string,
  expectedWorkspace?: string,
): Binding {
  if (
    !snapshot?.workspaceId ||
    snapshot.archivedAt ||
    (expectedWorkspace && expectedWorkspace !== snapshot.workspaceId)
  ) {
    throw new RouteReviewError('已绑定的聊天不可用，请在设置页重新选择消息去向。');
  }
  return { workspaceId: snapshot.workspaceId, agentId };
}

async function checkBinding(api: PaseoApi, agentId: string, expectedWorkspace?: string): Promise<Binding> {
  const binding = agentBinding((await api.agents.ref(agentId).refresh())?.agent, agentId, expectedWorkspace);
  await readWorkspace(api, binding.workspaceId);
  return binding;
}

async function agentConfig(
  api: PaseoApi,
  launch: Launch,
  cwd: string,
  InvalidSelection = ActionError,
): Promise<PaseoAgentConfig> {
  const profile =
    launch.kind === 'profile'
      ? (await api.config.get()).config.agentProfiles?.find(
          (candidate) => candidate.id === launch.profileId,
        )
      : undefined;
  const selection =
    launch.kind === 'provider'
      ? {
          provider: launch.provider,
          model: launch.model,
          modeId: launch.mode,
          thinkingOptionId: launch.thinking,
          systemPrompt: launch.systemPrompt,
          options: undefined,
        }
      : profile;
  if (!selection) throw new InvalidSelection('选定的 Agent profile 已不存在。');
  const available = (await api.providers.listAvailable()).providers.find(
    (p) => p.provider === selection.provider,
  );
  if (!available?.available) throw new InvalidSelection('选定的 Provider 当前不可用。');
  const [models, modes] = await Promise.all([
    api.providers.listModels(available.provider, { cwd }),
    api.providers.listModes(available.provider, { cwd }),
  ]);
  if (models.error || modes.error) throw new Error('无法读取 Provider 参数，请检查宿主。');
  const model = selection.model
    ? models.models?.find((m) => m.id === selection.model)
    : (models.models?.find((m) => m.isDefault) ?? models.models?.find((m) => m.isSelectable !== false));
  if (!model || model.isSelectable === false)
    throw new InvalidSelection('所选模型不可用，请更新消息去向。');
  const thinking = selection.thinkingOptionId;
  if (
    (launch.kind === 'provider' && model.thinkingOptions?.length && !thinking) ||
    (thinking && !model.thinkingOptions?.some((option) => option.id === thinking))
  ) {
    throw new InvalidSelection('请为所选模型选择有效的思考强度。');
  }
  if (selection.modeId && !modes.modes?.some((option) => option.id === selection.modeId)) {
    throw new InvalidSelection('所选模式不可用，请更新消息去向。');
  }
  return {
    provider: `${available.provider}/${model.id}`,
    modeId: selection.modeId,
    thinkingOptionId: thinking,
    systemPrompt: selection.systemPrompt,
    ...(profile && { options: { ...profile.featureValues, ...profile.options } }),
  };
}

// Projection can split a turn across pages. Include the whole oldest turn and
// fail closed if a provider cannot establish which inbound message owns it.
async function readTurn(
  agent: PaseoAgentHandle,
  messageId: string,
  expectedText: string,
  searchHistory = false,
  knownTurnId?: string,
) {
  let cursor: Page['startCursor'] = null;
  let snapshot: Page['agent'] = null;
  let accumulated: Page['entries'] = [];
  do {
    const page = await agent.timeline.refetch({
      direction: cursor ? 'before' : 'tail',
      cursor: cursor ?? undefined,
      limit: 96,
      projection: 'canonical',
      wholeTurns: true,
    });
    if (page.error || page.staleCursor || (page.reset && cursor))
      throw new Error('无法核对 Paseo 回合历史。');
    snapshot ??= page.agent;
    accumulated = page.entries.concat(accumulated);
    const source = page.entries.find(
      (e) => e.item.type === 'user_message' && e.item.clientMessageId === messageId,
    );
    if (source) {
      if (source.item.type !== 'user_message' || source.item.text !== expectedText) {
        throw new ActionError('宿主修改或合并了消息，无法确认答复归属。', knownTurnId);
      }
      if (knownTurnId && source.turnId !== knownTurnId) {
        throw new ActionError('宿主时间线与已保存的回合不一致，请在 Paseo 核对。', knownTurnId);
      }
      if (!source.turnId) return { snapshot, seen: true, turnId: undefined, text: undefined };
      const turn = accumulated.filter((e) => e.turnId === source.turnId);
      if (turn.some((e) => e.item.type === 'user_message' && e.item.clientMessageId !== messageId)) {
        throw new ActionError('此回合包含其他来源的消息，无法单独投递。', knownTurnId);
      }
      const assistant = turn.findLast((e) => e.item.type === 'assistant_message' && e.item.text.trim());
      const lastResult = turn.findLast((e) => e.item.type === 'error' || e === assistant);
      // Paseo 0.19.3 appends its terminal diagnostic as an untagged assistant row.
      // A provider's own error row can instead be a retry, followed by a valid answer.
      const afterTurn = accumulated[accumulated.findLastIndex((e) => e.turnId === source.turnId) + 1];
      const systemError =
        afterTurn &&
        !afterTurn.turnId &&
        afterTurn.item.type === 'assistant_message' &&
        !afterTurn.item.messageId &&
        afterTurn.item.text.startsWith('[System Error] ');
      const unresolvedError =
        systemError ||
        (lastResult?.item.type === 'error' && !turn.some((entry) => entry.turnMetrics?.length));
      return {
        snapshot,
        seen: true,
        turnId: source.turnId,
        unresolvedError,
        entries: turn,
        latestTurn:
          accumulated.findLast((e) => e.turnId || e.item.type === 'user_message')?.turnId ===
          source.turnId,
        text: assistant?.item.type === 'assistant_message' ? assistant.item.text : undefined,
      };
    }
    cursor = searchHistory && page.hasOlder ? page.startCursor : null;
  } while (cursor);
  if (snapshot?.archivedAt) throw new RouteReviewError('聊天已归档，请重新选择消息去向。', knownTurnId);
  if (knownTurnId) throw new ActionError('未找到已保存回合对应的原消息，请在 Paseo 核对。', knownTurnId);
  return { snapshot, seen: false, turnId: undefined, text: undefined };
}

export async function ownsActiveChannelTurn(
  agent: PaseoAgentHandle,
  messageId: string,
  expectedText: string,
  knownTurnId?: string,
) {
  try {
    const turn = await readTurn(agent, messageId, expectedText, false, knownTurnId);
    return Boolean(turn.turnId && turn.snapshot?.activeTurn?.turnId === turn.turnId && !turn.snapshot.archivedAt);
  } catch {
    return false;
  }
}

type DaemonLock = { pid: number; listen: string; serverId: string; ownerEndpoint?: string };
type WorkerOwnerRecord = { pid: number; supervisorPid: number; serverId: string; ownerEndpoint: string; startedAt: string };

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readWorkerOwnerRecord(home: string, lock: DaemonLock): Promise<WorkerOwnerRecord | undefined> {
  let record: Partial<WorkerOwnerRecord>;
  try {
    record = JSON.parse(await readFile(join(home, 'worker-owner-endpoint.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (
    !Number.isSafeInteger(record?.pid) ||
    record.supervisorPid !== lock.pid ||
    record.serverId !== lock.serverId ||
    typeof record.ownerEndpoint !== 'string' ||
    !record.ownerEndpoint ||
    typeof record.startedAt !== 'string' ||
    !isRunning(record.pid!)
  ) {
    return undefined;
  }
  return record as WorkerOwnerRecord;
}

async function readDaemonState(home: string) {
  const lock = JSON.parse(await readFile(join(home, 'paseo.pid'), 'utf8')) as DaemonLock;
  if (!Number.isSafeInteger(lock.pid) || !lock.listen || !lock.serverId) throw new Error('Paseo daemon 尚未就绪。');
  // Paseo 0.22.0 的 TCP 监听不再接受本地凭据；旧版 supervisor 不在 paseo.pid 写 ownerEndpoint，
  // 由其 worker 另行发布到 worker-owner-endpoint.json。
  const worker = lock.ownerEndpoint ? undefined : await readWorkerOwnerRecord(home, lock);
  const ownerEndpoint = lock.ownerEndpoint || worker?.ownerEndpoint;
  return {
    address: ownerEndpoint ? `unix://${ownerEndpoint}` : lock.listen,
    owner: Boolean(ownerEndpoint),
    identity: JSON.stringify([
      lock.pid, lock.serverId, lock.listen, lock.ownerEndpoint, worker?.pid, worker?.startedAt, worker?.ownerEndpoint,
    ]),
  };
}

export async function resolveDaemonTarget(home: string) {
  const initial = await readDaemonState(home);
  return {
    address: initial.address,
    async credential(): Promise<string | undefined> {
      if ((await readDaemonState(home)).identity !== initial.identity) throw new Error('Paseo daemon 已重启，请重连。');
      if (initial.owner) return undefined;
      return (await readFile(join(home, 'local-credential'), 'utf8')).trim();
    },
  };
}

export class PaseoHost {
  readonly #home: string;
  readonly #api?: PaseoApi;
  readonly #inspectWorkspaceRecovery?: InspectWorkspaceRecovery;
  readonly #wasCanceled?: (agentId: string, turnId: string) => boolean;
  readonly #clients = new Set<ReturnType<typeof createHostClient>>();
  readonly #stop = new AbortController();

  constructor({
    home = process.env.PASEO_HOME ?? join(homedir(), '.paseo'),
    api,
    inspectWorkspaceRecovery,
    wasCanceled,
  }: {
    home?: string; api?: PaseoApi; inspectWorkspaceRecovery?: InspectWorkspaceRecovery;
    wasCanceled?: (agentId: string, turnId: string) => boolean;
  } = {}) {
    this.#home = home;
    this.#api = api;
    this.#inspectWorkspaceRecovery = inspectWorkspaceRecovery;
    this.#wasCanceled = wasCanceled;
  }

  async close() {
    this.#stop.abort();
    await Promise.allSettled([...this.#clients].map((client) => client.close()));
  }

  async #withApi<T>(action: (api: PaseoApi, inspect?: InspectWorkspaceRecovery) => Promise<T>): Promise<T> {
    this.#stop.signal.throwIfAborted();
    if (this.#api) return action(this.#api, this.#inspectWorkspaceRecovery);
    const target = await resolveDaemonTarget(this.#home);
    this.#stop.signal.throwIfAborted();
    const client = createHostClient(target.address, {
      clientId: 'paseo-channel',
      clientType: 'cli',
      appVersion: '0.19.3',
      logger: quiet,
      connectTimeoutMs: 8000,
      reconnect: { enabled: false },
      localCredential: async () => {
        const credential = await target.credential();
        this.#stop.signal.throwIfAborted();
        return credential;
      },
    });
    this.#clients.add(client);
    const api = createPaseoApi(client);
    try {
      await client.connect();
      this.#stop.signal.throwIfAborted();
      return await action(api, (id) => client.inspectWorkspaceRecovery(id));
    } finally {
      this.#clients.delete(client);
      await api.dispose().finally(() => client.close());
    }
  }

  catalog(): Promise<Catalog> {
    return this.#withApi(async (api) => {
      const [agentEntries, workspaceEntries, projectList, config, available] = await Promise.all([
        listAll<{ agent: PaseoAgent }>((cursor) => api.agents.list({ page: { limit: 100, cursor } })),
        listAll<PaseoWorkspace>((cursor) => api.workspaces.list({ page: { limit: 100, cursor } })),
        api.projects.list(),
        api.config.get(),
        api.providers.listAvailable(),
      ]);
      const workspaces = workspaceEntries
        .filter((w) => !w.archivingAt)
        .map((w) => ({ id: w.id, name: w.name }));
      const byId = new Map(workspaces.map((w) => [w.id, w.name]));
      return {
        workspaces,
        agents: agentEntries.flatMap(({ agent }) =>
          agent.archivedAt || !agent.workspaceId || !byId.has(agent.workspaceId)
            ? []
            : [
                {
                  id: agent.id,
                  name: agent.title || agent.id,
                  workspace: byId.get(agent.workspaceId)!,
                  summary: [
                    agent.provider,
                    agent.model,
                    agent.currentModeId,
                    agent.effectiveThinkingOptionId ?? agent.thinkingOptionId,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                },
              ],
        ),
        projects: projectList.projects.map((p) => ({
          id: p.projectId,
          name: p.projectDisplayName,
          git: p.projectKind === 'git',
        })),
        profiles: (config.config.agentProfiles ?? []).map((p) => ({
          id: p.id,
          name: p.name,
          summary: [p.provider, p.model, p.modeId, p.thinkingOptionId].filter(Boolean).join(' · '),
        })),
        providers: available.providers
          .filter((p) => p.available)
          .map((p) => ({ id: p.provider, name: p.provider })),
      };
    });
  }

  options(provider: string, workspaceId?: string, projectId?: string): Promise<Options> {
    return this.#withApi(async (api) => {
      const cwd = workspaceId
        ? (await readWorkspace(api, workspaceId)).workspaceDirectory
        : projectId
          ? (await readProject(api, projectId)).projectRootPath
          : undefined;
      const [models, modes] = await Promise.all([
        api.providers.listModels(provider, { cwd }),
        api.providers.listModes(provider, { cwd }),
      ]);
      if (models.error || modes.error) throw new Error('读取模型或模式失败。');
      return {
        models: (models.models ?? [])
          .filter((m) => m.isSelectable !== false)
          .map((m) => ({
            id: m.id,
            name: m.label,
            thinking: (m.thinkingOptions ?? []).map((o) => ({ id: o.id, name: o.label })),
          })),
        modes: (modes.modes ?? []).map((m) => ({ id: m.id, name: m.label })),
      };
    });
  }

  branches(projectId: string): Promise<string[]> {
    return this.#withApi(async (api) => {
      const project = await readProject(api, projectId);
      return projectBranches(project);
    });
  }

  resolve(
    route: Route,
    title: string,
    key: string,
    previous?: Binding,
    assertCurrent?: () => void,
  ): Promise<Binding> {
    return this.#withApi(async (api, inspect) => {
      if (previous && route.kind === 'project') {
        const { workspaceId, agentId } = previous;
        const snapshot = (await api.agents.ref(agentId).refresh())?.agent;
        requireWorkspace(await findProjectWorkspace(api.workspaces.ref(workspaceId), inspect));
        return agentBinding(snapshot, agentId, workspaceId);
      }
      if (previous) return checkBinding(api, previous.agentId, previous.workspaceId);
      if (route.kind === 'agent') return checkBinding(api, route.agentId);
      // The binding key is a locally-generated UUID, persisted before the first
      // network call. A crash after creation can recover by ID even if the
      // selected profile or group title has changed since the first attempt.
      const tag = createHash('sha256').update(key).digest('hex').slice(0, 16);
      const workspaceId = route.kind === 'workspace' ? route.workspaceId : `wks_${tag}`;
      const recovered = (await api.agents.ref(key).refresh())?.agent;
      let workspace = api.workspaces.ref(workspaceId);
      const existing = route.kind === 'project'
        ? await findProjectWorkspace(workspace, inspect)
        : requireWorkspace(await workspace.refresh());
      if (recovered) {
        const binding = agentBinding(recovered, key, workspaceId);
        if (recovered.labels['paseo-channel.binding'] !== key) {
          throw new RouteReviewError('已绑定的聊天不可用，请重新选择消息去向。');
        }
        requireWorkspace(existing);
        return binding;
      }
      const name = title.trim().slice(0, 200);
      let config: PaseoAgentConfig;
      if (existing?.workspaceDirectory) {
        config = await agentConfig(
          api,
          route.launch,
          existing.workspaceDirectory,
          route.kind === 'project' ? RouteReviewError : ActionError,
        );
      } else if (route.kind === 'project') {
        const project = await readProject(api, route.projectId);
        await checkProjectDirectory(project.projectRootPath);
        config = await agentConfig(api, route.launch, project.projectRootPath, RouteReviewError);
        if (route.baseBranch && !(await projectBranches(project)).includes(route.baseBranch)) {
          throw new RouteReviewError('基准分支不存在，请在设置页重新选择。');
        }
        this.#stop.signal.throwIfAborted();
        assertCurrent?.();
        workspace = await api.workspaces.create({
          title: name,
          workspaceId,
          idempotencyKey: `paseo-channel-workspace-${key}`,
          source: route.baseBranch
            ? {
                kind: 'worktree',
                projectId: project.projectId,
                cwd: project.projectRootPath,
                action: 'branch-off',
                refName: route.baseBranch,
                branchName: `im/${tag}`,
                worktreeSlug: `im-${tag}`,
              }
            : { kind: 'directory', projectId: project.projectId, path: project.projectRootPath },
        });
      } else {
        throw new RouteReviewError('工作区目录不可用，请重新选择。');
      }
      this.#stop.signal.throwIfAborted();
      assertCurrent?.();
      const agent = await workspace.agents.create({
        config,
        title: name,
        agentId: key,
        idempotencyKey: `paseo-channel-agent-${key}`,
        labels: { 'paseo-channel.binding': key },
      });
      return { workspaceId: workspace.id, agentId: agent.id };
    });
  }

  run(
    agentId: string,
    messageId: string,
    text: string,
    recovering: boolean,
    options: RunOptions = {},
  ): Promise<{ text: string; turnId: string; permission?: boolean }> {
    return this.#withApi(async (api, inspect) => {
      const agent = api.agents.ref(agentId);
      // The canonical timeline contains tool outcomes, but not the terminal turn_canceled event.
      // Subscribe before sending so even a turn canceled before its first poll is observable.
      const canceledTurns = new Set<string>();
      const subscription = agent.timeline?.subscribe?.(({ agentId: source, event }) => {
        if (source === agentId && event.type === 'turn_canceled' && event.turnId) {
          canceledTurns.add(event.turnId);
        }
      });
      try {
        await subscription?.ready;
        let knownTurnId = options.turnId;
        let observation =
          recovering || knownTurnId
            ? await readTurn(agent, messageId, text, true, knownTurnId)
            : undefined;
        if (!observation?.seen) {
          // Admission is durable in the host. Identical queued/completed sends
          // coalesce by key; a pending receipt of unknown outcome refuses replay.
          if (!recovering && !knownTurnId && options.projectWorkspaceId) {
            requireWorkspace(await findProjectWorkspace(api.workspaces.ref(options.projectWorkspaceId), inspect));
          }
          this.#stop.signal.throwIfAborted();
          options.assertCurrent?.();
          options.beforeSubmit?.();
          await agent.send(text, {
            messageId,
            activeTurnBehavior: 'queue',
            ...(options.historyContext && {
              attachments: [{
                type: 'text', mimeType: 'text/plain', contextKind: 'chat_history', text: options.historyContext,
              }],
            }),
          });
        }
        let unsettledAt: number | undefined;
        while (!this.#stop.signal.aborted) {
          observation ??= await readTurn(agent, messageId, text, recovering || !!knownTurnId, knownTurnId);
          const { snapshot, turnId } = observation;
          if (turnId && !knownTurnId) {
            options.onTurnKnown?.(turnId);
            knownTurnId = turnId;
          }
          if (snapshot?.archivedAt)
            throw new RouteReviewError('聊天已归档，请重新选择消息去向。', knownTurnId);
          const activeId = snapshot?.activeTurn?.turnId;
          const running =
            snapshot?.status === 'running' || snapshot?.status === 'initializing' || Boolean(activeId);
          const otherTurn = Boolean(activeId && turnId && activeId !== turnId);
          const pendingApproval = Boolean(snapshot?.pendingPermissions?.length);
          if (turnId) {
            const ownActive = activeId === turnId;
            const waiting = ownActive && pendingApproval;
            const canceled = () => canceledTurns.has(turnId) || this.#wasCanceled?.(agentId, turnId);
            const settled = snapshot && (!running || otherTurn);
            const hostError = settled && observation.latestTurn && !otherTurn && snapshot.status === 'error';
            let stage: '执行中' | '等待批准' | undefined;
            if (ownActive && !canceled()) stage = waiting ? '等待批准' : '执行中';
            if (options.onProgress) {
              const entries = observation.entries ?? [];
              const calls = collectToolCalls(entries);
              const { tools, toolCalls } = describeToolProgress(
                calls, options.includeToolDetails, snapshot?.cwd,
              );
              const confirmedReply = settled && !hostError && !observation.unresolvedError && observation.text;
              if (options.includeTimeline && !canceled() && (stage || confirmedReply)) {
                // The host already projects consecutive text deltas into complete rows.
                const timeline = describeProgressTimeline(entries, toolCalls ? calls : [], snapshot?.cwd);
                await options.onProgress(stage, tools, toolCalls, timeline);
              } else if (toolCalls) await options.onProgress(stage, tools, toolCalls);
              else await options.onProgress(stage, tools);
            }
            if (canceled()) throw new CanceledTurnError('本轮已取消。', turnId);
            if (waiting) return { ...permissionReply, turnId };
            if (settled) {
              if (hostError) throw new ActionError('Paseo 回合失败，请在 Paseo 查看详情。', turnId);
              if (observation.unresolvedError) {
                throw new ActionError('原回合出现异常，未能确认最终答复，请在 Paseo 核对。', turnId);
              }
              if (observation.text) return { text: observation.text, turnId };
            }
          }
          // Queue acknowledgment, provider user row, turn ID and final text can
          // arrive in separate snapshots. Give quiet timelines time to settle.
          if (!running && !pendingApproval) {
            unsettledAt ??= Date.now();
            if (Date.now() - unsettledAt > 10_000) {
              const queue = await agent.queue.list();
              if (!queue.items.some((item) => item.id === messageId)) {
                throw new ActionError('未找到可确认归属的最终答复，请在 Paseo 查看该聊天。', knownTurnId);
              }
              unsettledAt = Date.now();
            }
          } else {
            unsettledAt = undefined;
          }
          await delay(800, undefined, { signal: this.#stop.signal });
          observation = undefined;
        }
        throw new Error('Paseo 连接已关闭。');
      } finally {
        await subscription?.release();
      }
    });
  }
}
