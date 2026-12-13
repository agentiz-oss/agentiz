import type { Migration } from '@nodeknit/app-manager';
import { up as upInit, down as downInit } from './umzug/1785000000000_init_app_agentiz';
import { up as upWorkerJobs, down as downWorkerJobs } from './umzug/1785000001000_worker_jobs';
import { up as upOptionalRepo, down as downOptionalRepo } from './umzug/1785000002000_optional_project_repo';
import { up as upAgentWorkers, down as downAgentWorkers } from './umzug/1785000003000_agent_workers';
import {
  up as upTaskSources,
  down as downTaskSources,
} from './umzug/1785000004000_task_sources_and_tracker';
import {
  up as upCommentSync,
  down as downCommentSync,
} from './umzug/1785000005000_task_comment_sync';
import {
  up as upWorkerProvisioning,
  down as downWorkerProvisioning,
} from './umzug/1785000006000_worker_admin_provisioning';
import {
  up as upRunLogProjectScope,
  down as downRunLogProjectScope,
} from './umzug/1785000007000_run_log_project_scope';
import {
  up as upRepairEmptySpecs,
  down as downRepairEmptySpecs,
} from './umzug/1785000008000_repair_empty_pipeline_specs';
import {
  up as upRunConversationLineage,
  down as downRunConversationLineage,
} from './umzug/1785000009000_run_conversation_lineage';
import {
  up as upPipelineWorkerWorkspace,
  down as downPipelineWorkerWorkspace,
} from './umzug/1785000010000_pipeline_worker_workspace';
import {
  up as upGenericRepositories,
  down as downGenericRepositories,
} from './umzug/1787000000000_generic_repositories';
import {
  up as upWorkerRepositoryScope,
  down as downWorkerRepositoryScope,
} from './umzug/1787000100000_worker_repository_scope';
import {
  up as upTaskBranchRef,
  down as downTaskBranchRef,
} from './umzug/1787000200000_task_branch_ref';
import {
  up as upRunDiffs,
  down as downRunDiffs,
} from './umzug/1787000300000_run_diffs';
import {
  up as upWorkspaceGitReview,
  down as downWorkspaceGitReview,
} from './umzug/1787000400000_workspace_git_review';
import {
  up as upRunInteractions,
  down as downRunInteractions,
} from './umzug/1787000500000_run_interactions';
import {
  up as upWorkerGitPushRoots,
  down as downWorkerGitPushRoots,
} from './umzug/1787000600000_worker_git_push_roots';
import {
  up as upWorkspaceProposalOptionalRepository,
  down as downWorkspaceProposalOptionalRepository,
} from './umzug/1787000700000_workspace_proposal_optional_repository';
import { up as upManualWorkerExecutors, down as downManualWorkerExecutors } from './umzug/1787000800000_manual_worker_executors';
import { up as upRunLogStreamIndex, down as downRunLogStreamIndex } from './umzug/1787000900000_run_log_stream_index';
import { up as upHarnessLimits, down as downHarnessLimits } from './umzug/1788000000000_harness_limits';
import { up as upRunTokenUsage, down as downRunTokenUsage } from './umzug/1788000100000_run_token_usage';
import { up as upSubscriptionAlignReset, down as downSubscriptionAlignReset } from './umzug/1788000200000_subscription_align_reset';
import { up as upAgentActivities, down as downAgentActivities } from './umzug/1788000300000_agent_activities';
import { up as upProposalStash, down as downProposalStash } from './umzug/1788000400000_proposal_stash';
import {
  up as upAssistantConversations,
  down as downAssistantConversations,
} from './umzug/1788000500000_assistant_conversations';
import {
  up as upTaskAttachments,
  down as downTaskAttachments,
} from './umzug/1788000600000_task_attachments';
import {
  up as upWorkflowSpecs,
  down as downWorkflowSpecs,
} from './umzug/1788000700000_workflow_specs';
import {
  up as upWorkflowRuns,
  down as downWorkflowRuns,
} from './umzug/1788000800000_workflow_runs';
import {
  up as upProjectMembers,
  down as downProjectMembers,
} from './umzug/1788000900000_project_members';
import {
  up as upRunVerdict,
  down as downRunVerdict,
} from './umzug/1788001000000_run_verdict';
import {
  up as upWorkflowHumanGate,
  down as downWorkflowHumanGate,
} from './umzug/1788001100000_workflow_human_gate';
import {
  up as upRunInput,
  down as downRunInput,
} from './umzug/1788001200000_run_input';
import {
  up as upRunBranch,
  down as downRunBranch,
} from './umzug/1788001300000_run_branch';
import {
  up as upHarnessLastPoke,
  down as downHarnessLastPoke,
} from './umzug/1788001400000_harness_last_poke';
import {
  up as upSubscriptionKeepWindowsOpen,
  down as downSubscriptionKeepWindowsOpen,
} from './umzug/1788001500000_subscription_keep_windows_open';
import {
  up as upRepositoryWatch,
  down as downRepositoryWatch,
} from './umzug/1788001700000_repository_watch';
import {
  up as upHarnessLimitChangeAt,
  down as downHarnessLimitChangeAt,
} from './umzug/1788001600000_harness_limit_change_at';
import {
  up as upHarnessAuthState,
  down as downHarnessAuthState,
} from './umzug/1788001800000_harness_auth_state';
import {
  up as upActivityInstallationScope,
  down as downActivityInstallationScope,
} from './umzug/1788001900000_activity_installation_scope';
import { up as upConfigRevisions, down as downConfigRevisions } from './umzug/1788002000000_config_revisions';
import { up as upWorkflowVariables, down as downWorkflowVariables } from './umzug/1788002100000_workflow_variables';
import { up as upHumanRequests, down as downHumanRequests } from './umzug/1788002200000_human_requests';
import { up as upWorkerFiles, down as downWorkerFiles } from './umzug/1788002300000_worker_files';
import { up as upManagedWorkspaces, down as downManagedWorkspaces } from './umzug/1788002400000_managed_workspaces';
import { up as upTaskDependencies, down as downTaskDependencies } from './umzug/1788002500000_task_dependencies';
import { up as upRequestSummary, down as downRequestSummary } from './umzug/1788002600000_request_summary';
import { up as upHarnessPolicy, down as downHarnessPolicy } from './umzug/1788002700000_harness_policy';
import { up as upWorkflowMarks, down as downWorkflowMarks } from './umzug/1788002800000_workflow_marks';

export const umzugExports: Migration[] = [
  {
    name: 'init_app_agentiz',
    timestamp: 1785000000000,
    up: upInit,
    down: downInit,
  },
  {
    name: 'worker_jobs',
    timestamp: 1785000001000,
    up: upWorkerJobs,
    down: downWorkerJobs,
  },
  {
    name: 'optional_project_repo',
    timestamp: 1785000002000,
    up: upOptionalRepo,
    down: downOptionalRepo,
  },
  {
    name: 'agent_workers',
    timestamp: 1785000003000,
    up: upAgentWorkers,
    down: downAgentWorkers,
  },
  {
    name: 'task_sources_and_tracker',
    timestamp: 1785000004000,
    up: upTaskSources,
    down: downTaskSources,
  },
  {
    name: 'task_comment_sync',
    timestamp: 1785000005000,
    up: upCommentSync,
    down: downCommentSync,
  },
  {
    name: 'worker_admin_provisioning',
    timestamp: 1785000006000,
    up: upWorkerProvisioning,
    down: downWorkerProvisioning,
  },
  {
    name: 'run_log_project_scope',
    timestamp: 1785000007000,
    up: upRunLogProjectScope,
    down: downRunLogProjectScope,
  },
  {
    name: 'repair_empty_pipeline_specs',
    timestamp: 1785000008000,
    up: upRepairEmptySpecs,
    down: downRepairEmptySpecs,
  },
  {
    name: 'run_conversation_lineage',
    timestamp: 1785000009000,
    up: upRunConversationLineage,
    down: downRunConversationLineage,
  },
  {
    name: 'pipeline_worker_workspace',
    timestamp: 1785000010000,
    up: upPipelineWorkerWorkspace,
    down: downPipelineWorkerWorkspace,
  },
  // Deliberately numbered after the GitLab layer's 1786000000000: it copies that layer's data.
  {
    name: 'generic_repositories',
    timestamp: 1787000000000,
    up: upGenericRepositories,
    down: downGenericRepositories,
  },
  {
    name: 'worker_repository_scope',
    timestamp: 1787000100000,
    up: upWorkerRepositoryScope,
    down: downWorkerRepositoryScope,
  },
  {
    name: 'task_branch_ref',
    timestamp: 1787000200000,
    up: upTaskBranchRef,
    down: downTaskBranchRef,
  },
  {
    name: 'run_diffs',
    timestamp: 1787000300000,
    up: upRunDiffs,
    down: downRunDiffs,
  },
  {
    name: 'workspace_git_review',
    timestamp: 1787000400000,
    up: upWorkspaceGitReview,
    down: downWorkspaceGitReview,
  },
  {
    name: 'run_interactions',
    timestamp: 1787000500000,
    up: upRunInteractions,
    down: downRunInteractions,
  },
  {
    name: 'worker_git_push_roots',
    timestamp: 1787000600000,
    up: upWorkerGitPushRoots,
    down: downWorkerGitPushRoots,
  },
  {
    name: 'workspace_proposal_optional_repository',
    timestamp: 1787000700000,
    up: upWorkspaceProposalOptionalRepository,
    down: downWorkspaceProposalOptionalRepository,
  },
  {
    name: 'manual_worker_executors',
    timestamp: 1787000800000,
    up: upManualWorkerExecutors,
    down: downManualWorkerExecutors,
  },
  {
    name: 'run_log_stream_index',
    timestamp: 1787000900000,
    up: upRunLogStreamIndex,
    down: downRunLogStreamIndex,
  },
  {
    name: 'harness_limits',
    timestamp: 1788000000000,
    up: upHarnessLimits,
    down: downHarnessLimits,
  },
  {
    name: 'run_token_usage',
    timestamp: 1788000100000,
    up: upRunTokenUsage,
    down: downRunTokenUsage,
  },
  {
    name: 'subscription_align_reset',
    timestamp: 1788000200000,
    up: upSubscriptionAlignReset,
    down: downSubscriptionAlignReset,
  },
  {
    name: 'agent_activities',
    timestamp: 1788000300000,
    up: upAgentActivities,
    down: downAgentActivities,
  },
  {
    name: 'proposal_stash',
    timestamp: 1788000400000,
    up: upProposalStash,
    down: downProposalStash,
  },
  {
    name: 'assistant_conversations',
    timestamp: 1788000500000,
    up: upAssistantConversations,
    down: downAssistantConversations,
  },
  {
    name: 'task_attachments',
    timestamp: 1788000600000,
    up: upTaskAttachments,
    down: downTaskAttachments,
  },
  {
    name: 'workflow_specs',
    timestamp: 1788000700000,
    up: upWorkflowSpecs,
    down: downWorkflowSpecs,
  },
  {
    name: 'workflow_runs',
    timestamp: 1788000800000,
    up: upWorkflowRuns,
    down: downWorkflowRuns,
  },
  {
    name: 'project_members',
    timestamp: 1788000900000,
    up: upProjectMembers,
    down: downProjectMembers,
  },
  {
    name: 'run_verdict',
    timestamp: 1788001000000,
    up: upRunVerdict,
    down: downRunVerdict,
  },
  {
    name: 'workflow_human_gate',
    timestamp: 1788001100000,
    up: upWorkflowHumanGate,
    down: downWorkflowHumanGate,
  },
  {
    name: 'run_input',
    timestamp: 1788001200000,
    up: upRunInput,
    down: downRunInput,
  },
  {
    name: 'run_branch',
    timestamp: 1788001300000,
    up: upRunBranch,
    down: downRunBranch,
  },
  {
    name: 'harness_last_poke',
    timestamp: 1788001400000,
    up: upHarnessLastPoke,
    down: downHarnessLastPoke,
  },
  {
    name: 'subscription_keep_windows_open',
    timestamp: 1788001500000,
    up: upSubscriptionKeepWindowsOpen,
    down: downSubscriptionKeepWindowsOpen,
  },
  {
    name: 'harness_limit_change_at',
    timestamp: 1788001600000,
    up: upHarnessLimitChangeAt,
    down: downHarnessLimitChangeAt,
  },
  {
    name: 'repository_watch',
    timestamp: 1788001700000,
    up: upRepositoryWatch,
    down: downRepositoryWatch,
  },
  {
    name: 'harness_auth_state',
    timestamp: 1788001800000,
    up: upHarnessAuthState,
    down: downHarnessAuthState,
  },
  {
    name: 'activity_installation_scope',
    timestamp: 1788001900000,
    up: upActivityInstallationScope,
    down: downActivityInstallationScope,
  },
  {
    name: 'config_revisions',
    timestamp: 1788002000000,
    up: upConfigRevisions,
    down: downConfigRevisions,
  },
  {
    name: 'workflow_variables',
    timestamp: 1788002100000,
    up: upWorkflowVariables,
    down: downWorkflowVariables,
  },
  {
    name: 'human_requests',
    timestamp: 1788002200000,
    up: upHumanRequests,
    down: downHumanRequests,
  },
  {
    name: 'worker_files',
    timestamp: 1788002300000,
    up: upWorkerFiles,
    down: downWorkerFiles,
  },
  {
    name: 'managed_workspaces',
    timestamp: 1788002400000,
    up: upManagedWorkspaces,
    down: downManagedWorkspaces,
  },
  {
    name: 'task_dependencies',
    timestamp: 1788002500000,
    up: upTaskDependencies,
    down: downTaskDependencies,
  },
  {
    name: 'request_summary',
    timestamp: 1788002600000,
    up: upRequestSummary,
    down: downRequestSummary,
  },
  {
    name: 'harness_policy',
    timestamp: 1788002700000,
    up: upHarnessPolicy,
    down: downHarnessPolicy,
  },
  {
    name: 'workflow_marks',
    timestamp: 1788002800000,
    up: upWorkflowMarks,
    down: downWorkflowMarks,
  },
];
