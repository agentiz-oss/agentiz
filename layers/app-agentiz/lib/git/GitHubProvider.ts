import { GitProvider } from './GitProvider';
import { normalizeFileChanges } from './GitProvider';
import type {
  CommentResult,
  CommitChangesParams,
  CommitResult,
  ListTasksParams,
  NormalizedExternalComment,
  NormalizedExternalTask,
  OpenPullRequestParams,
  PullRequestResult,
  PullRequestState,
  ResolvedRef,
} from './GitProvider';

const DEFAULT_API_BASE = 'https://api.github.com';

interface GitHubIssue {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: string;
  labels: Array<{ name: string } | string>;
  pull_request?: unknown;
}

interface GitHubIssueComment {
  id: number;
  html_url: string | null;
  body: string | null;
  created_at: string | null;
  user: { login: string } | null;
}

/**
 * GitHub implementation of the abstract GitProvider, using the plain REST v3 API via fetch
 * (no @octokit dependency). Issue read/write endpoints are simple GET/PATCH/POST calls;
 * commitChanges uses the lower-level Git Data API (blobs -> tree -> commit -> ref update) so a
 * single call can push an arbitrary set of file changes as one commit.
 */
export class GitHubProvider extends GitProvider {
  private get apiBase(): string {
    return this.repo.baseUrl?.replace(/\/$/, '') || DEFAULT_API_BASE;
  }

  private get htmlBase(): string {
    // api.github.com -> github.com; GHE api base already points at the right host.
    if (!this.repo.baseUrl) return 'https://github.com';
    return this.repo.baseUrl.replace(/\/api\/v3$/, '').replace(/\/$/, '');
  }

  private async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.apiBase}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.credentials.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`GitHub API ${method} ${path} failed: ${res.status} ${text.slice(0, 500)}`);
    }
    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
  }

  /**
   * A task that came from a linked repository carries a namespaced external id
   * (`gh-<repoId>-<number>`), because one Agentiz project aggregates repositories. Everything sent
   * to GitHub has to use the bare issue number again.
   *
   * A plain number does not match and passes through unchanged, so this is a superset of the old
   * behaviour — the same approach as GitLabProvider.toIssueIid.
   */
  private toIssueNumber(externalId: string): string {
    return /^gh-(\d+)-(\d+)$/.exec(externalId)?.[2] ?? externalId;
  }

  private normalizeIssue(issue: GitHubIssue): NormalizedExternalTask {
    return {
      externalId: String(issue.number),
      externalUrl: issue.html_url,
      title: issue.title,
      description: issue.body ?? '',
      tags: issue.labels.map((l) => (typeof l === 'string' ? l : l.name)),
      externalStatus: issue.state,
      raw: issue,
    };
  }

  async testConnection(): Promise<boolean> {
    try {
      await this.request('GET', '/user');
      return true;
    } catch {
      return false;
    }
  }

  async listTasks(params: ListTasksParams): Promise<NormalizedExternalTask[]> {
    const search = new URLSearchParams({ state: 'all', per_page: '100' });
    if (params.updatedSince) search.set('since', params.updatedSince.toISOString());
    if (params.query) {
      for (const [key, value] of Object.entries(params.query)) {
        if (value != null) search.set(key, String(value));
      }
    }
    const issues = await this.request<GitHubIssue[]>(
      'GET',
      `/repos/${this.repo.owner}/${this.repo.repo}/issues?${search.toString()}`,
    );
    // The issues endpoint also returns pull requests; those are not tracker tasks.
    return issues.filter((issue) => !issue.pull_request).map((issue) => this.normalizeIssue(issue));
  }

  async getTask(externalId: string): Promise<NormalizedExternalTask> {
    const issue = await this.request<GitHubIssue>(
      'GET',
      `/repos/${this.repo.owner}/${this.repo.repo}/issues/${this.toIssueNumber(externalId)}`,
    );
    return this.normalizeIssue(issue);
  }

  async updateTaskStatus(externalId: string, status: string): Promise<void> {
    const closedStatuses = new Set(['done', 'cancelled', 'ignored']);
    await this.request('PATCH', `/repos/${this.repo.owner}/${this.repo.repo}/issues/${this.toIssueNumber(externalId)}`, {
      state: closedStatuses.has(status) ? 'closed' : 'open',
    });
  }

  async commentOnTask(externalId: string, body: string): Promise<CommentResult> {
    const comment = await this.request<{ id: number; html_url: string }>(
      'POST',
      `/repos/${this.repo.owner}/${this.repo.repo}/issues/${this.toIssueNumber(externalId)}/comments`,
      { body },
    );
    return { id: String(comment.id), url: comment.html_url };
  }

  async listComments(externalId: string): Promise<NormalizedExternalComment[]> {
    const comments = await this.request<GitHubIssueComment[]>(
      'GET',
      `/repos/${this.repo.owner}/${this.repo.repo}/issues/${this.toIssueNumber(externalId)}/comments?per_page=100`,
    );
    return comments.map((comment) => ({
      externalId: String(comment.id),
      externalUrl: comment.html_url ?? null,
      authorName: comment.user?.login ?? null,
      body: comment.body ?? '',
      createdAt: comment.created_at ?? null,
      raw: comment,
    }));
  }

  async resolveRef(ref: string): Promise<ResolvedRef> {
    // /commits/{ref} accepts a branch, a tag and a SHA alike, so one call covers every form
    // `source.branch` may take.
    const commit = await this.request<{ sha: string }>(
      'GET',
      `/repos/${this.repo.owner}/${this.repo.repo}/commits/${encodeURIComponent(ref)}`,
    );
    return { ref, sha: commit.sha };
  }

  async commitChanges(params: CommitChangesParams): Promise<CommitResult> {
    const { owner, repo } = this.repo;
    const baseBranch = params.baseBranch || this.repo.defaultBranch || 'main';

    const baseRef = await this.request<{ object: { sha: string } }>(
      'GET',
      `/repos/${owner}/${repo}/git/ref/heads/${baseBranch}`,
    );
    const baseCommitSha = baseRef.object.sha;

    let branchHeadSha = baseCommitSha;
    try {
      const branchRef = await this.request<{ object: { sha: string } }>(
        'GET',
        `/repos/${owner}/${repo}/git/ref/heads/${params.branch}`,
      );
      branchHeadSha = branchRef.object.sha;
    } catch {
      await this.request('POST', `/repos/${owner}/${repo}/git/refs`, {
        ref: `refs/heads/${params.branch}`,
        sha: baseCommitSha,
      });
    }

    const baseCommit = await this.request<{ tree: { sha: string } }>(
      'GET',
      `/repos/${owner}/${repo}/git/commits/${branchHeadSha}`,
    );

    // `base_tree` below patches the existing tree incrementally, which is exactly what makes
    // `sha: null` mean "remove this path" rather than "empty file".
    const treeEntries: Array<Record<string, unknown>> = [];
    const upsert = async (path: string, content: string, encoding: 'utf-8' | 'base64', mode?: string) => {
      const blob = await this.request<{ sha: string }>('POST', `/repos/${owner}/${repo}/git/blobs`, {
        content,
        encoding,
      });
      treeEntries.push({ path, mode: mode ?? '100644', type: 'blob', sha: blob.sha });
    };
    const remove = (path: string) => {
      treeEntries.push({ path, mode: '100644', type: 'blob', sha: null });
    };

    for (const op of normalizeFileChanges(params.changes)) {
      if (op.op === 'upsert') {
        await upsert(op.path, op.content, op.encoding, op.mode);
        continue;
      }
      if (op.op === 'delete') {
        remove(op.path);
        continue;
      }
      // A rename is a delete plus an upsert in the same tree. Without new content GitHub has no
      // blob to point the new path at, so the old one is read first.
      remove(op.from);
      if (op.content !== undefined) {
        await upsert(op.to, op.content, op.encoding ?? 'utf-8', op.mode);
      } else {
        const existing = await this.request<{ content: string; encoding: string }>(
          'GET',
          `/repos/${owner}/${repo}/contents/${encodeURIComponent(op.from)}?ref=${encodeURIComponent(branchHeadSha)}`,
        );
        await upsert(op.to, existing.content.replace(/\n/g, ''), 'base64', op.mode);
      }
    }

    const tree = await this.request<{ sha: string }>('POST', `/repos/${owner}/${repo}/git/trees`, {
      base_tree: baseCommit.tree.sha,
      tree: treeEntries,
    });

    const commit = await this.request<{ sha: string; html_url: string }>(
      'POST',
      `/repos/${owner}/${repo}/git/commits`,
      { message: params.message, tree: tree.sha, parents: [branchHeadSha] },
    );

    await this.request('PATCH', `/repos/${owner}/${repo}/git/refs/heads/${params.branch}`, {
      sha: commit.sha,
      force: true,
    });

    return { sha: commit.sha, url: `${this.htmlBase}/${owner}/${repo}/commit/${commit.sha}` };
  }

  async openPullRequest(params: OpenPullRequestParams): Promise<PullRequestResult> {
    const pr = await this.request<{ html_url: string; number: number }>(
      'POST',
      `/repos/${this.repo.owner}/${this.repo.repo}/pulls`,
      {
        title: params.title,
        body: params.body,
        head: params.branch,
        base: params.baseBranch || this.repo.defaultBranch || 'main',
      },
    );
    return { url: pr.html_url, number: pr.number };
  }

  async pullRequestState(number: number | string): Promise<PullRequestState> {
    const pr = await this.request<{ state: string; merged?: boolean; merged_at?: string | null }>(
      'GET', `/repos/${this.repo.owner}/${this.repo.repo}/pulls/${encodeURIComponent(String(number))}`,
    );
    if (pr.merged || pr.merged_at) return 'merged';
    return pr.state === 'open' ? 'open' : 'closed';
  }
}
