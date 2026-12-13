import { AbstractApp, AppManager, Collection, CollectionHandler } from '@nodeknit/app-manager';
import type { Migration } from '@nodeknit/app-manager';
import { AdminizerMiddlewareDefinition, AppAdminizer } from '@nodeknit/app-adminizer';
import { agentizModelConfig } from './lib/panel/modelConfigs';
import { panelInbox } from './lib/panel/inboxPanel';
import { isPageRequest, panelShell, redirectToLogin } from './lib/panel/panelShell';
import type { DocumentationSource } from '@nodeknit/app-adminizer';
import path from 'path';
import { fileURLToPath } from 'url';
import { AppMCP } from '@nodeknit/app-mcp';
import { AgentizAssistantService } from './lib/ai/AgentizAssistantService';
import { buildAgentizAgentSkills } from './lib/ai/agentSkills';
import cron, { type ScheduledTask } from 'node-cron';
import { migrations } from './migrations';
import { AgentProject } from './models/AgentProject';
import { AgentProjectMember } from './models/AgentProjectMember';
import { AgentRole } from './models/AgentRole';
import { PipelineSpec } from './models/PipelineSpec';
import { AgentTask } from './models/AgentTask';
import { AgentTaskDependency } from './models/AgentTaskDependency';
import { TaskDependencyService } from './services/TaskDependencyService';
import { AgentRun } from './models/AgentRun';
import { AgentStageExecution } from './models/AgentStageExecution';
import { AgentRunLog } from './models/AgentRunLog';
import { AgentRunJob } from './models/AgentRunJob';
import { AgentRunEventDedup } from './models/AgentRunEventDedup';
import { AgentRunResultDedup } from './models/AgentRunResultDedup';
import { AgentWorker } from './models/AgentWorker';
import { AgentTaskSource } from './models/AgentTaskSource';
import { AgentTaskComment } from './models/AgentTaskComment';
import { AgentTaskAttachment } from './models/AgentTaskAttachment';
import { AgentGitConnection } from './models/AgentGitConnection';
import { AgentRepository } from './models/AgentRepository';
import { AgentProjectRepository } from './models/AgentProjectRepository';
import { AgentRunDiff } from './models/AgentRunDiff';
import { AgentRunInteraction } from './models/AgentRunInteraction';
import { AgentWorkspaceProposal } from './models/AgentWorkspaceProposal';
import { AgentHarnessSubscription } from './models/AgentHarnessSubscription';
import { AgentWorkerHarness } from './models/AgentWorkerHarness';
import { AgentHarnessUsageSample } from './models/AgentHarnessUsageSample';
import { AgentActivity } from './models/AgentActivity';
import { AgentActivitySeen } from './models/AgentActivitySeen';
import { AgentAssistantConversation } from './models/AgentAssistantConversation';
import { AgentWorkflowSpec } from './models/AgentWorkflowSpec';
import { AgentWorkflowRun } from './models/AgentWorkflowRun';
import { AgentApprovalRequest } from './models/AgentApprovalRequest';
import { AgentConfigRevision } from './models/AgentConfigRevision';
import { AgentWorkflowVariable } from './models/AgentWorkflowVariable';
import { AgentWorkflowMark } from './models/AgentWorkflowMark';
import { AgentTaskWorkspace } from './models/AgentTaskWorkspace';
import { AgentCapacityService } from './services/AgentCapacityService';
import { AgentJobReaperService } from './services/AgentJobReaperService';
import { AgentTaskWorkspaceService } from './services/AgentTaskWorkspaceService';
import { AgentWorkerQueueService } from './services/AgentWorkerQueueService';
import { AgentWorkerRegistryService } from './services/AgentWorkerRegistryService';
import { GitSyncService } from './services/GitSyncService';
import { TaskSourceSyncService } from './services/TaskSourceSyncService';
import { RepositoryResolverService } from './services/RepositoryResolverService';
import {
    createGitProvider,
    githubProviderAdapter,
    registerTaskGitProviderResolver,
    registerTaskRepositoryResolver,
    unregisterTaskGitProviderResolver,
    unregisterTaskRepositoryResolver,
} from './lib/git';
import type { GitProviderAdapter } from './lib/git';
import { GitProviderCollectionHandler } from './lib/git/GitProviderCollection';
import { GitProviderPanelCollectionHandler } from './lib/git/GitProviderPanelCollection';
import { ActivityNotifierCollectionHandler } from './lib/ActivityNotifierCollection';
import { WebhookMapperCollectionHandler } from './lib/WebhookMapperCollection';
import { HarnessLimitProviderCollectionHandler } from './lib/HarnessLimitProviderCollection';
import { registerActivityNotifier, unregisterActivityNotifier } from './lib/activityNotifiers';
import { SpeechToTextCollectionHandler } from './lib/speechToText';
import { DashboardActivityNotifier } from './lib/notifications/DashboardActivityNotifier';
import { forgetAdminizerNotifications, useAdminizerNotifications } from './lib/notifications/dashboardNotifications';
import { forgetNotifySettingStorage, notifyPolicySettingSlots, useNotifySettingStorage } from './lib/notifications/policySettings';
import { NotificationPolicyService } from './services/NotificationPolicyService';
import { notificationRoutes } from './lib/notificationRoutes';
import { agentizWorkflowEvents, forgetWorkflowEvents, useWorkflowEvents } from './lib/workflow/events';
import { agentizWorkflowNodes } from './lib/workflow/nodes';
import { AgentizWorkflowSpecProvider } from './lib/workflow/specProvider';
import { AgentizWorkflowRunStore } from './lib/workflow/runStore';
import { AgentizWorkflowHost } from './lib/workflow/host';
import type { NodeTypeDefinition, WorkflowHost, WorkflowSpecProvider } from '@nodeknit/app-workflow';
import { githubIssuesTaskManagerAdapter } from './lib/taskManager/GitHubIssuesTaskManager';
import { TaskManagerCollectionHandler } from './lib/taskManager/TaskManagerCollection';
import type { TaskManagerAdapter } from './lib/taskManager';
import { maskProjectForUI, restoreMaskedSecrets } from './lib/secrets';
import { GLOBAL_TOKENS, PROJECT_TOKENS, agentizAccessRightTokens } from './lib/access/tokens';
import { agentizAdminLinks, agentizAdminLinkTemplates, assertScreensAreRootRoutes } from './lib/panel/adminLinks';
import { guardGlobal, guardProject, hasPanelSession, panelActor, requirePanelUser, requestAccessCache } from './lib/access/panelGuard';
import { projectIdsForUser } from './lib/access/projectAccess';
import { installAgentizAccessRoles } from './lib/access/roleSeed';
import { installAgentizAccessGraph } from './lib/access/accessGraph';
import { memberRoutes } from './lib/memberRoutes';
import { taskRoutes } from './lib/taskRoutes';
import { repositoryRoutes } from './lib/repositoryRoutes';
import { pipelineRoutes } from './lib/pipelineRoutes';
import { workerRoutes } from './lib/workerRoutes';
import { runRoutes } from './lib/runRoutes';
import { viewerRoutes } from './lib/viewerRoutes';
import { createWorkerApiRouter, WORKER_API_BASE } from './lib/workerApiRouter';
import { AGENT_API_BASE, createAgentApiRouter } from './lib/agentApi/agentApiRouter';
import { createPrivacyPolicyRouter, PRIVACY_POLICY_PATH } from './lib/privacyPolicyRouter';
import { scheduleServerVersionAnnouncement } from './lib/serverVersion';
import { startMachineTaskDigest, stopMachineTaskDigest } from './lib/notifications/machineTasks';
import { startWorkerFileSweeper, stopWorkerFileSweeper } from './lib/workerFiles';
import { agentizMcpTools } from './mcp/agentizTools';
import type { IMcpTool } from '@nodeknit/app-mcp';
import { adminizerModuleStylesheet } from './lib/adminizerModuleUrl';
import { renderAgentizApp } from './lib/panel/render';

/** Sync cadence for every active project. Per-project pollIntervalSec is honoured inside the tick. */
const SYNC_CRON = process.env.AGENTIZ_SYNC_CRON ?? '*/10 * * * *';

export class AppAgentiz extends AbstractApp {
    appId: string = 'app-agentiz';
    name: string = 'App Agentiz';

    private syncTask: ScheduledTask | null = null;
    /** Cancels the pending "сервер обновился" check — see lib/serverVersion.ts. */
    private cancelVersionAnnouncement: (() => void) | null = null;

    /**
     * Идентификаторы, которые реестр навигации выдал нашим ссылкам и шаблонам.
     *
     * Не вычисляются повторно в `unmount()`: id считает сам adminizer (`slug(type):slug(name)`), и
     * повторение этой формулы у нас разошлось бы с ней ровно в тот день, когда она изменится.
     */
    private registeredAdminLinks: { links: string[]; templates: string[] } = { links: [], templates: [] };

    @Collection
    migrations: Migration[] = migrations.umzug;

    @Collection
    models: any[] = [
        AgentProject,
        AgentProjectMember,
        AgentRole,
        PipelineSpec,
        AgentTask,
        AgentRun,
        AgentStageExecution,
        AgentRunLog,
        AgentRunJob,
        AgentRunEventDedup,
        AgentRunResultDedup,
        AgentWorker,
        AgentTaskSource,
        AgentTaskComment,
        AgentTaskAttachment,
        AgentGitConnection,
        AgentRepository,
        AgentProjectRepository,
        AgentRunDiff,
        AgentRunInteraction,
        AgentWorkspaceProposal,
        AgentHarnessSubscription,
        AgentWorkerHarness,
        AgentHarnessUsageSample,
        AgentActivity,
        AgentActivitySeen,
        AgentAssistantConversation,
        AgentWorkflowSpec,
        AgentWorkflowRun,
        AgentApprovalRequest,
        // History of a director's configuration changes; read through the Agent API only.
        AgentConfigRevision,
        AgentWorkflowVariable,
        AgentWorkflowMark,
        // A worker directory that belongs to one task and is removed after its PR is merged.
        AgentTaskWorkspace,
        // «Задача ждёт задачу» — edges started by TaskDependencyService.
        AgentTaskDependency,
    ];

    @Collection
    mcpTools: IMcpTool[] = agentizMcpTools;

    /**
     * Facts about tasks, declared so they show up in `emitter.getAllEvents()` — the catalogue the
     * workflow canvas offers when a trigger names an event. The emitting itself is a model hook
     * (see models/AgentTask.ts); declaring and emitting are separate on purpose in app-manager.
     */
    @Collection
    events: any[] = agentizWorkflowEvents;

    /**
     * The workflow palette: "задача пришла" as a trigger, the check that decides whether it is
     * worth a run, and the run itself (lib/workflow/nodes.ts). Contributed as data through
     * `@nodeknit/app-workflow`'s collection, and imported as types only — with the engine absent
     * or disabled nothing here is read and app-agentiz mounts exactly as before.
     */
    @Collection
    workflowNodes: NodeTypeDefinition[] = agentizWorkflowNodes;

    /**
     * Operator documentation of the panel: markdown next to the code it describes, contributed to
     * app-adminizer's `documentation` collection and served by adminizer's own viewer, search and
     * assistant skills. Articles name the pages and models they belong to (`urls:` / `models:` in
     * the frontmatter), which is what puts them into the contextual table of contents of a page.
     */
    @Collection
    documentation: DocumentationSource[] = [
        {
            dir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'docs/panel'),
            defaultLocale: 'ru',
            section: 'Agentiz',
            // In dev an edited article shows up on the next request; in prod the files cannot
            // change under a running process, so the watcher would only cost a file descriptor.
            watch: process.env.NODE_ENV !== 'production',
        },
    ];

    /** Where those graphs are stored — the engine keeps no tables of its own. */
    @Collection
    workflowSpecProviders: WorkflowSpecProvider[] = [new AgentizWorkflowSpecProvider()];

    /**
     * Durable run state. The engine's in-memory default would be enough for a graph that finishes
     * in one pass, but `agentiz.pipeline` parks a flow for as long as a pipeline runs — long
     * enough to meet a deploy.
     */
    @Collection
    workflowStores: Array<{ runStore: unknown }> = [{ runStore: new AgentizWorkflowRunStore() }];

    /** Permissions/secrets/notifications seam; without it the engine falls back to a deny-all host. */
    @Collection
    workflowHost: WorkflowHost[] = [new AgentizWorkflowHost()];

    /**
     * Git hosting adapters. app-agentiz owns the collection and the abstraction, every concrete
     * platform is contributed by a layer — GitHub below, GitLab by app-agentiz-gitlab-integration.
     */
    @CollectionHandler('gitProviders')
    gitProvidersHandler = new GitProviderCollectionHandler();

    @Collection
    gitProviders: GitProviderAdapter[] = [githubProviderAdapter];

    /**
     * How a platform's half of «Git-провайдеры» reads: its name, its OAuth application form, where
     * that application is created, which scopes it asks for. The screen is one and lives here; the
     * knowledge is two layers' and arrives as data, because the core importing
     * app-agentiz-github-integration is exactly the layer boundary this collection exists to keep.
     *
     * app-agentiz contributes nothing itself — it hosts no OAuth application — and an empty
     * collection is a working state: the connections already authorized stay visible and only the
     * buttons that would need a layer are absent.
     */
    @CollectionHandler('gitProviderPanels')
    gitProviderPanelsHandler = new GitProviderPanelCollectionHandler();

    /**
     * Remote task/project management systems. Separate from `gitProviders` on purpose: a project
     * may read its tasks from Jira and push its code to GitLab, so "where tasks come from" and
     * "where code lives" are independent extension points. app-agentiz ships the GitHub Issues
     * adapter; GitLab comes from app-agentiz-gitlab-integration, Jira/YouTrack/… from their own
     * layers.
     */
    @CollectionHandler('taskManagers')
    taskManagersHandler = new TaskManagerCollectionHandler();

    @Collection
    taskManagers: TaskManagerAdapter[] = [githubIssuesTaskManagerAdapter];

    /**
     * Listeners for feed events — a question asked, a review waiting, a run finished (see
     * services/ActivityService.ts). app-agentiz owns the events and contributes no *push*
     * notifier: reaching a phone means tokens, credentials and device bookkeeping, which belong
     * to the layer that owns those devices (app-agentiz-mobile-api).
     *
     * The one listener it does contribute is DashboardActivityNotifier — the Adminizer bell,
     * whose recipient is a user of the panel this layer already runs inside, so no credential and
     * no device registry enters the core. It is registered from `mount()` (it needs the Adminizer
     * instance), not declared as a collection item.
     */
    @CollectionHandler('activityNotifiers')
    activityNotifiersHandler = new ActivityNotifierCollectionHandler();

    /**
     * Speech-to-text for voice answers to agents' requests (lib/speechToText.ts). The core owns
     * no provider and no key; the layer that configures transcription contributes one.
     */
    @CollectionHandler('speechToText')
    speechToTextHandler = new SpeechToTextCollectionHandler();

    /**
     * Who understands an incoming webhook delivery. A provider layer contributes the format it
     * knows (GitHub repository events today); the layer that actually serves the public endpoint
     * reads the same registry. Both sides are optional — with no receiver installed nothing is
     * served and the repository poll carries everything.
     */
    @CollectionHandler('webhookMappers')
    webhookMappersHandler = new WebhookMapperCollectionHandler();

    /**
     * The notification policy slot (AGENTIZ_NOTIFY_POLICY): which event types reach push/bell,
     * per project and pipeline. An app-manager setting, so it changes without a deploy; the feed
     * is written regardless of anything in it.
     */
    @Collection
    settings: any[] = notifyPolicySettingSlots;

    /**
     * Provider-specific knowledge about harness usage limits (Claude, Codex, …). The core owns
     * subscriptions, claim gates and scheduling; a provider layer contributes only "how this
     * provider's refusal looks and where its percentages come from". With an empty collection
     * everything runs in manual mode.
     */
    @CollectionHandler('harnessLimitProviders')
    harnessLimitProvidersHandler = new HarnessLimitProviderCollectionHandler();

    @Collection
    adminizerMiddlewares: AdminizerMiddlewareDefinition[] = [
        // The shell of the panel: `/dashboard` opens the overview, and every page of the panel —
        // not only ours — gets the Agentiz sidebar and the project switcher as shared props. A raw
        // function, not a route: the dispatcher runs it on every request under the prefix, and
        // it decides for itself what is a page (`lib/panel/panelShell.ts`).
        panelShell,
        // The built-in task tracker and task-source management live in lib/taskRoutes.ts.
        ...taskRoutes,
        // Connections, mirrored repositories and project links — shared by every platform.
        ...repositoryRoutes,
        // ACP-agent assignment and pipeline-spec editing.
        ...pipelineRoutes,
        // Worker fleet: registration, tokens, allowlists.
        ...workerRoutes,
        // The notification policy: the defaults page and the endpoints every scope editor uses.
        ...notificationRoutes,
        // One run's stages, logs and diff.
        ...runRoutes,
        // The viewer's timezone, for client-side timestamp formatting in the modules.
        ...viewerRoutes,
        // Who takes part in a project and in which role — the only editor of AgentProjectMember.
        ...memberRoutes,
        {
            route: '/agentiz',
            method: 'get',
            handler: async (req, res) => {
                const method = req.query._method as string | undefined;
                // A browser without a session goes to the login form and comes back here after it;
                // the JSON calls below keep answering 401, which is what a script can act on.
                if (!method && isPageRequest(req) && !hasPanelSession(req)) return redirectToLogin(req, res);
                if (!requirePanelUser(req, res)) return undefined;

                if (method === 'getInbox') {
                    // The same rows the screen was rendered with, for the refresh after a decision:
                    // a row leaves this list because its entity closed, never because time passed,
                    // so re-reading is the only honest way to find out that it is gone.
                    return res.json({ data: await panelInbox(req) });
                }

                if (method === 'getProjects') {
                    // The project picker every Agentiz screen opens with. It reads Sequelize
                    // directly, so the access graph — which only covers the panel's generic CRUD —
                    // never narrows it; this is where that narrowing happens instead.
                    const projects = await AgentProject.findAll({
                        where: { id: await projectIdsForUser(panelActor(req), PROJECT_TOKENS.read, requestAccessCache(req)) },
                        order: [['createdAt', 'DESC']],
                    });
                    return res.json({ data: projects.map(maskProjectForUI) });
                }

                if (method === 'getProjectStats') {
                    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : '';
                    if (!await guardProject(req, res, projectId, PROJECT_TOKENS.read)) return undefined;

                    const [taskRows, runRows, pipelineCount, workers] = await Promise.all([
                        AgentTask.findAll({
                            where: { projectId },
                            attributes: ['status', [AgentTask.sequelize!.fn('COUNT', '*'), 'count']],
                            group: ['status'],
                            raw: true,
                        }) as unknown as Promise<Array<{ status: string; count: string }>>,
                        AgentRun.findAll({
                            where: { projectId },
                            attributes: ['status', [AgentRun.sequelize!.fn('COUNT', '*'), 'count']],
                            group: ['status'],
                            raw: true,
                        }) as unknown as Promise<Array<{ status: string; count: string }>>,
                        PipelineSpec.count({ where: { projectId } }),
                        AgentWorkerRegistryService.list(),
                    ]);

                    // A worker is not scoped to a project until an allowlist says so, so "workers
                    // available here" counts an empty allowlist (= every project) as included.
                    const projectWorkers = workers.filter(
                        (worker) => !worker.allowedProjectIds || worker.allowedProjectIds.length === 0
                            || worker.allowedProjectIds.includes(projectId),
                    );
                    const onlineWorkers = projectWorkers.filter(
                        (worker) => worker.status === 'active' && worker.contactState() === 'online',
                    ).length;

                    const recentRuns = await AgentRun.findAll({
                        where: { projectId },
                        order: [['createdAt', 'DESC']],
                        limit: 8,
                    });

                    return res.json({
                        data: {
                            tasksByStatus: Object.fromEntries(taskRows.map((row) => [row.status, Number(row.count)])),
                            runsByStatus: Object.fromEntries(runRows.map((row) => [row.status, Number(row.count)])),
                            pipelineCount,
                            workers: { total: projectWorkers.length, online: onlineWorkers },
                            recentRuns: recentRuns.map((run) => run.toJSON()),
                        },
                    });
                }

                // Everything that is not an `_method` call is an address in the tree — one
                // registered route serves all of it, because the dispatcher matches a prefix.
                return renderAgentizApp(req, res);
            },
        },
        {
            route: '/agentiz',
            method: 'post',
            handler: async (req, res) => {
                try {
                    const method = req.body?._method as string | undefined;
                    if (!requirePanelUser(req, res)) return undefined;

                    if (method === 'testConnection') {
                        const projectId = String(req.body?.projectId ?? '');
                        if (!await guardProject(req, res, projectId, PROJECT_TOKENS.projectConfigure)) return undefined;
                        const project = await AgentProject.findByPk(projectId);
                        if (!project) return res.status(404).json({ message: 'Project not found' });
                        const provider = createGitProvider(project);
                        const ok = await provider.testConnection();
                        return res.json({ data: { ok } });
                    }

                    if (method === 'updateProjectSecrets') {
                        const projectId = String(req.body?.projectId ?? '');
                        if (!await guardProject(req, res, projectId, PROJECT_TOKENS.projectConfigure)) return undefined;
                        const project = await AgentProject.findByPk(projectId);
                        if (!project) return res.status(404).json({ message: 'Project not found' });
                        // Sending back SECRET_MASK means "keep what is stored" — see lib/secrets.ts.
                        const secrets = restoreMaskedSecrets(req.body?.secrets, project.secrets);
                        await project.update({ secrets });
                        return res.json({ data: maskProjectForUI(project) });
                    }

                    if (method === 'syncProject') {
                        const projectId = String(req.body?.projectId ?? '');
                        if (!await guardProject(req, res, projectId, PROJECT_TOKENS.projectConfigure)) return undefined;
                        const result = await GitSyncService.syncProject(projectId);
                        // One "синхронизировать" action covers everything wired to the project:
                        // its own repository plus every configured task manager.
                        const sources = await TaskSourceSyncService.syncProject(projectId);
                        return res.json({ data: { ...result, sources } });
                    }

                    if (method === 'syncAll') {
                        // Across every project at once, so it is an installation-wide action and
                        // not a project one: an administrator, or the graph's support token.
                        if (!guardGlobal(req, res, GLOBAL_TOKENS.projectAdmin, 'Синхронизация всех проектов доступна администратору')) return undefined;
                        const results = await GitSyncService.syncAllActiveProjects();
                        return res.json({ data: results });
                    }

                    return res.status(400).json({ message: `Unknown _method: ${method ?? '(none)'}` });
                } catch (error: any) {
                    return res.status(400).json({ message: error?.message ?? String(error) });
                }
            },
        },
    ];

    constructor(appManager: AppManager) {
        super(appManager);
    }

    async mount(): Promise<void> {
        // Models are registered by _mount() after the constructor runs, so the UserAP
        // association and Adminizer configs are wired here.
        AgentProject.associate(this.appManager.sequelize);
        // `membership: { via: 'user', group: 'group' }` in the access graph names these two
        // aliases; without them the graph refuses to compile and every project-scoped list 500s.
        AgentProjectMember.associate(this.appManager.sequelize);

        const configs = [
            agentizModelConfig(AgentProject),
            agentizModelConfig(AgentRole),
            agentizModelConfig(PipelineSpec),
            agentizModelConfig(AgentTask),
            agentizModelConfig(AgentRun),
            agentizModelConfig(AgentStageExecution),
            agentizModelConfig(AgentRunLog),
            agentizModelConfig(AgentRunJob),
            agentizModelConfig(AgentWorker),
            agentizModelConfig(AgentTaskSource),
            agentizModelConfig(AgentTaskComment),
            agentizModelConfig(AgentTaskAttachment),
            agentizModelConfig(AgentGitConnection),
            agentizModelConfig(AgentRepository),
            agentizModelConfig(AgentProjectRepository),
            agentizModelConfig(AgentRunDiff),
            agentizModelConfig(AgentRunInteraction),
            agentizModelConfig(AgentHarnessSubscription),
            // Both carry @AdminizerModel and both are named by the `agentiz` access graph. A model
            // the graph includes but the panel never registered is its one fail-soft branch — a
            // boot warning and the model silently left unfiltered — so registration is what makes
            // the declaration true. They earn their place on their own too: the activity feed is
            // the project's journal, and a workspace proposal is what holds a worker's directory.
            agentizModelConfig(AgentActivity),
            agentizModelConfig(AgentWorkspaceProposal),
            // The graph's membership model. It has to be a registered resource or `resolveMembership`
            // cannot find it and every covered list answers 500 — and it stays *outside* the graph
            // itself, closed by the global `agentiz-project-members` token, because whoever may read
            // membership rows would otherwise read them in every project they belong to.
            agentizModelConfig(AgentProjectMember),
            // Named by the graph for the same reason as the two above: a decision waiting for a
            // person carries the reviewer's words about somebody's task, and a model the graph
            // includes but the panel never registered is left outside the boundary with only a
            // warning.
            agentizModelConfig(AgentApprovalRequest),
        ].map((item) => ({ appId: this.appId, item }));
        await this.appManager.collectionStorage.append('adminizerModelConfigs', configs);

        // "Which repository does this task belong to" is now a core question: the link lives in
        // agentiz_project_repositories, and provider layers only supply tokens and adapters. A
        // project with no links at all resolves to null here and falls back to its own repoConfig.
        registerTaskGitProviderResolver(this.appId, (task, project) =>
            RepositoryResolverService.resolveProvider(task, project),
        );
        registerTaskRepositoryResolver(this.appId, (task, project) =>
            RepositoryResolverService.resolveRepository(task, project),
        );

        // Mounted on the root app, outside Adminizer's /dashboard prefix: workers are machines with
        // their own bearer tokens, not admin sessions. See lib/workerApiRouter.ts.
        this.appManager.app.use(WORKER_API_BASE, createWorkerApiRouter());
        console.log(`[AppAgentiz] worker API mounted at ${WORKER_API_BASE}`);

        // Same placement for the Agent API: its callers are agents inside runs, holding a run token
        // (lib/agentApi/runToken.ts), never an admin session.
        this.appManager.app.use(AGENT_API_BASE, createAgentApiRouter());
        console.log(`[AppAgentiz] agent API mounted at ${AGENT_API_BASE}`);

        // Same reasoning as the Worker API: a Google Play listing links here directly and must
        // load with no admin session, so it is mounted outside /dashboard too.
        this.appManager.app.use(PRIVACY_POLICY_PATH, createPrivacyPolicyRouter());
        console.log(`[AppAgentiz] privacy policy mounted at ${PRIVACY_POLICY_PATH}`);

        AgentWorkerQueueService.start();
        // Runs whether or not the in-process drainer does: with the remote Worker API enabled the
        // drainer is off, and that is exactly when leases get abandoned.
        AgentJobReaperService.start();
        // Removes a task's own worker directory once its pull request is merged.
        AgentTaskWorkspaceService.start();
        // Schedule windows, declared subscription resets, provider refresh, sample retention.
        AgentCapacityService.start();
        // Tells administrators that a new build came up. Delayed, not run here: the phone's
        // notifier registers when its own layer mounts, after this one.
        this.cancelVersionAnnouncement = scheduleServerVersionAnnouncement();
        // The hourly summary of machine-made tasks' routine events (lib/notifications/machineTasks.ts).
        startMachineTaskDigest();
        // Bytes pulled from workers are a cache: deleted after a couple of days (lib/workerFiles.ts).
        startWorkerFileSweeper();
        // «Задача ждёт задачу»: re-judges waiting tasks every minute — the net under status writes
        // that bypass the model hook (services/TaskDependencyService.ts).
        TaskDependencyService.start();

        if (process.env.AGENTIZ_SYNC_ENABLED === 'true') {
            this.syncTask = cron.schedule(SYNC_CRON, () => {
                void GitSyncService.syncAllActiveProjects().catch((error) => {
                    console.error('[AppAgentiz] scheduled sync failed:', error);
                });
                // Configured task managers are pulled on the same cadence. TaskSourceSyncService
                // collects its errors per source instead of throwing, so one broken source cannot
                // stop the others.
                void TaskSourceSyncService.syncAllActiveProjects().catch((error) => {
                    console.error('[AppAgentiz] scheduled task-source sync failed:', error);
                });
            });
            console.log(`[AppAgentiz] tracker sync scheduled: ${SYNC_CRON}`);
        } else {
            console.log('[AppAgentiz] tracker sync disabled (set AGENTIZ_SYNC_ENABLED=true to enable)');
        }

        // app-adminizer and app-mcp are both declared appDependencies above, so both are already
        // mounted by the time this runs. The panel itself is entirely built into adminizer 5's
        // aiAssistant module; this only supplies the model + the MCP tool bridge.
        // AppManager.getApp() looks apps up by class name, but AppStorage is keyed by appId, so
        // it never finds anything here — go straight to appStorage with the real key instead.
        const adminizerApp = this.appManager.appStorage.get('app-adminizer')?.appInstance as AppAdminizer | undefined;
        const mcpApp = this.appManager.appStorage.get('app-mcp')?.appInstance as AppMCP | undefined;

        // The policy slot's value was loaded while the settings collection was processed; this
        // hands the readers the storage and the writer its model. Both before any event can fire.
        useNotifySettingStorage(this.appManager);
        NotificationPolicyService.use(this.appManager);

        // Task events reach the workflow engine through the app-manager emitter. Installed here,
        // before any request can write a task; until it is, emitting is a no-op rather than a
        // crash, which is what keeps the model hook safe in unit tests.
        useWorkflowEvents(this.appManager);

        if (adminizerApp) {
            // The access graph, handed over now that this layer's models are registered resources.
            // It cannot live in config/adminizer.ts: `Adminizer.init()` validates the declaration
            // and throws on a root that is not registered, and every model here arrives after init
            // through the `adminizerModelConfigs` collection above. See lib/access/accessGraph.ts.
            const graph = installAgentizAccessGraph(adminizerApp.adminizer as any);
            if (graph.blocking.length) {
                console.error(`[AppAgentiz] access graph is inert: ${graph.blocking.join(', ')} not registered as panel resources`);
            }
            if (graph.missing.length) {
                console.warn(`[AppAgentiz] access graph: ${graph.missing.join(', ')} not registered; those models stay outside the project boundary`);
            }

            // The token catalogue (lib/access/tokens.ts). Registering it does two things that
            // nothing else does: it puts every token into the group editor, so a role can be
            // handed out with a mouse, and it turns a typo into a token nobody carries rather than
            // into silence — `bypassToken` in particular is matched as a plain string by adminizer
            // and would otherwise fail without a word.
            adminizerApp.adminizer.accessRightsHelper.registerTokens(agentizAccessRightTokens());

            // Экраны Agentiz в реестре навигации — это и есть то, что ищет Ctrl/Cmd+K.
            //
            // Наш сайдбар в реестр не попадает: он проп страницы и живёт только на наших адресах.
            // Измерено до этой правки: палитра не находила ни «воркеров», ни «задач», ни «обзор» —
            // из всего дерева в ней была одна дверь «Agentiz». Регистрация идёт через тот же
            // публичный обработчик, что и навыки ассистента ниже, и с тем же владельцем
            // (`this.appId`), чтобы `unmount()` мог снять её целиком. Подробности и правила —
            // lib/panel/adminLinks.ts.
            const linkHandler = (adminizerApp.adminizer as any).adminLinkHandler;
            if (linkHandler) {
                assertScreensAreRootRoutes();
                for (const link of agentizAdminLinks()) {
                    // Дубликат — не повод падать на старте: adminizer бросает на повторное имя, а
                    // повторный mount() того же приложения штатен в разработке.
                    try {
                        this.registeredAdminLinks.links.push(linkHandler.add(link, this.appId));
                    } catch (error) {
                        console.warn(`[AppAgentiz] admin link "${link.name}" not registered: ${(error as Error).message}`);
                    }
                }
                for (const template of agentizAdminLinkTemplates()) {
                    try {
                        this.registeredAdminLinks.templates.push(linkHandler.addTemplate(template, this.appId));
                    } catch (error) {
                        console.warn(`[AppAgentiz] admin link template "${template.id}" not registered: ${(error as Error).message}`);
                    }
                }
            }

            // The role groups and the owners' membership rows. Idempotent, and deliberately here
            // rather than in the migration: migrations do not run in development, and an access
            // boundary present on only one of the two setups is worse than none. See
            // lib/access/roleSeed.ts for why the owner backfill only touches empty projects.
            try {
                const seeded = await installAgentizAccessRoles();
                if (seeded.groupsCreated || seeded.ownersLinked) {
                    console.log(`[AppAgentiz] access roles: ${seeded.groupsCreated} group(s) created, ${seeded.ownersLinked} owner membership(s) written`);
                }
            } catch (error) {
                console.warn('[AppAgentiz] access roles were not seeded:', error instanceof Error ? error.message : error);
            }

            // Second delivery channel for feed events: the panel's own bell. Registered here rather
            // than through the `activityNotifiers` collection because the notifier needs the
            // Adminizer instance — tying it to that instance being there is honest, and a panel
            // started without `notifications.enabled` simply reports back false.
            const notifications = useAdminizerNotifications(adminizerApp.adminizer);
            registerActivityNotifier(new DashboardActivityNotifier());
            console.log(notifications
                ? '[AppAgentiz] dashboard notifications enabled (class "agentiz")'
                : '[AppAgentiz] dashboard notifications are off (set notifications.enabled in the adminizer config)');
        }

        if (adminizerApp && mcpApp) {
            // Adminizer 5.0.0-build.12 ships read/update data skills but no create; add it here
            // until a build that ships create_model_record itself lands (then `add()` below would
            // throw on the duplicate id, which is exactly the signal to delete this).
            for (const skill of buildAgentizAgentSkills(adminizerApp.adminizer)) {
                try {
                    // The handler exists at runtime but is missing from the shipped type
                    // declarations of this adminizer build, hence the cast.
                    (adminizerApp.adminizer as any).aiAssistantAgentSkillHandler.add(skill, this.appId);
                } catch (error) {
                    console.warn(`[AppAgentiz] agent skill "${skill.id}" is already provided by adminizer, keeping the built-in one`);
                }
            }
            const assistant = new AgentizAssistantService(mcpApp, this.appManager);
            // The panel asks for the dialog list synchronously, so the stored conversations are
            // read into memory before the model can be reached — see lib/ai/assistantConversationHistory.ts.
            await assistant.loadConversations();
            adminizerApp.adminizer.aiAssistantHandler.registerModel(assistant, this.appId);
            console.log('[AppAgentiz] Agentiz Assistant registered with the Adminizer AI panel');
        } else {
            console.warn('[AppAgentiz] app-adminizer or app-mcp instance not found; Agentiz Assistant not registered');
        }
    }

    async unmount(): Promise<void> {
        if (this.syncTask) {
            this.syncTask.stop();
            this.syncTask = null;
        }
        this.cancelVersionAnnouncement?.();
        this.cancelVersionAnnouncement = null;
        stopMachineTaskDigest();
        TaskDependencyService.stop();
        stopWorkerFileSweeper();
        // Реестр навигации переживает наш аппликейшн: `add()` бросает на повторное имя, поэтому
        // ссылки надо снять, иначе повторный mount() в разработке зальёт консоль предупреждениями
        // и оставит в поиске адреса выключенного приложения. Владелец (`this.appId`) — то, что
        // разрешает `remove()` снять именно наши.
        const registry = ((this.appManager.appStorage.get('app-adminizer')?.appInstance as AppAdminizer | undefined)
            ?.adminizer as any)?.adminLinkHandler;
        if (registry) {
            for (const id of this.registeredAdminLinks.links) registry.remove(id, this.appId);
            for (const id of this.registeredAdminLinks.templates) registry.removeTemplate(id, this.appId);
        }
        this.registeredAdminLinks = { links: [], templates: [] };
        unregisterTaskGitProviderResolver(this.appId);
        unregisterTaskRepositoryResolver(this.appId);
        unregisterActivityNotifier('app-agentiz:activity-dashboard');
        forgetAdminizerNotifications();
        forgetNotifySettingStorage();
        NotificationPolicyService.forget();
        forgetWorkflowEvents();
        AgentWorkerQueueService.stop();
        AgentJobReaperService.stop();
        AgentTaskWorkspaceService.stop();
        AgentCapacityService.stop();
    }
}

export default AppAgentiz;
