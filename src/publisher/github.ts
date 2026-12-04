/** Minimal GitHub REST client (fetch-based). Which methods a service may call depends on the token it holds. */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type ReviewComment = {
  id: number;
  body: string;
  path: string;
  line: number | null;
  original_line: number | null;
  diff_hunk: string;
  created_at: string;
  user: { login: string };
  in_reply_to_id?: number;
};
export type IssueComment = { id: number; body: string; created_at: string; user: { login: string } };

export class GitHub {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly api = 'https://api.github.com',
  ) {}

  async req<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<T> {
    const res = await this.fetchImpl(`${this.api}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'radar-agents',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      if (okStatuses.includes(res.status)) return undefined as T;
      throw new Error(`GitHub ${method} ${path} → ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async getFile(repo: string, path: string, ref?: string): Promise<{ text: string; sha: string } | undefined> {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const r = await this.req<{ content?: string; sha: string } | undefined>('GET', `/repos/${repo}/contents/${path}${q}`, undefined, [404]);
    if (!r?.content) return undefined;
    return { text: Buffer.from(r.content, 'base64').toString('utf8'), sha: r.sha };
  }

  async listDir(repo: string, path: string, ref?: string): Promise<string[]> {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const r = await this.req<{ name: string }[] | undefined>('GET', `/repos/${repo}/contents/${path}${q}`, undefined, [404]);
    return (r ?? []).map((e) => e.name);
  }

  async branchSha(repo: string, branch: string): Promise<string | undefined> {
    const r = await this.req<{ object: { sha: string } } | undefined>('GET', `/repos/${repo}/git/ref/heads/${branch}`, undefined, [404]);
    return r?.object.sha;
  }

  async listBranches(repo: string, prefix: string): Promise<string[]> {
    const r = await this.req<{ ref: string }[] | undefined>('GET', `/repos/${repo}/git/matching-refs/heads/${prefix}`, undefined, [404]);
    return (r ?? []).map((x) => x.ref.replace('refs/heads/', ''));
  }

  /** One commit with all files on a NEW branch created from `base`. */
  async commitToNewBranch(repo: string, base: string, branch: string, files: { path: string; content: string }[], message: string) {
    const baseSha = await this.branchSha(repo, base);
    if (!baseSha) throw new Error(`base branch ${base} not found`);
    const baseCommit = await this.req<{ tree: { sha: string } }>('GET', `/repos/${repo}/git/commits/${baseSha}`);
    const tree = await this.req<{ sha: string }>('POST', `/repos/${repo}/git/trees`, {
      base_tree: baseCommit.tree.sha,
      tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })),
    });
    const commit = await this.req<{ sha: string }>('POST', `/repos/${repo}/git/commits`, { message, tree: tree.sha, parents: [baseSha] });
    await this.req('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
    return commit.sha;
  }

  /** One commit with these files on top of an EXISTING radar/NNN branch (the reviser's edits to an open Radar PR). */
  async commitToBranch(repo: string, branch: string, files: { path: string; content: string }[], message: string) {
    if (!/^radar\/\d{3}$/.test(branch)) throw new Error(`refusing to commit to ${branch}: only radar/NNN branches`);
    const head = await this.branchSha(repo, branch);
    if (!head) throw new Error(`branch ${branch} not found`);
    const headCommit = await this.req<{ tree: { sha: string } }>('GET', `/repos/${repo}/git/commits/${head}`);
    const tree = await this.req<{ sha: string }>('POST', `/repos/${repo}/git/trees`, {
      base_tree: headCommit.tree.sha,
      tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })),
    });
    const commit = await this.req<{ sha: string }>('POST', `/repos/${repo}/git/commits`, { message, tree: tree.sha, parents: [head] });
    // Not forced: if someone pushed meanwhile, this fails instead of overwriting their commit.
    await this.req('PATCH', `/repos/${repo}/git/refs/heads/${branch}`, { sha: commit.sha, force: false });
    return commit.sha;
  }

  listPRFiles(repo: string, pr: number) {
    return this.req<{ filename: string; status: string }[]>('GET', `/repos/${repo}/pulls/${pr}/files?per_page=100`);
  }

  /** Inline review comments on a PR. */
  listReviewComments(repo: string, pr: number) {
    return this.req<ReviewComment[]>('GET', `/repos/${repo}/pulls/${pr}/comments?per_page=100`);
  }

  /** Top-level conversation comments on a PR. */
  listIssueComments(repo: string, pr: number) {
    return this.req<IssueComment[]>('GET', `/repos/${repo}/issues/${pr}/comments?per_page=100`);
  }

  replyToReviewComment(repo: string, pr: number, commentId: number, body: string) {
    return this.req<{ id: number }>('POST', `/repos/${repo}/pulls/${pr}/comments/${commentId}/replies`, { body });
  }

  commentOnPR(repo: string, pr: number, body: string) {
    return this.req<{ id: number }>('POST', `/repos/${repo}/issues/${pr}/comments`, { body });
  }

  openPR(repo: string, head: string, base: string, title: string, body: string) {
    return this.req<{ number: number; html_url: string }>('POST', `/repos/${repo}/pulls`, { head, base, title, body });
  }

  openIssue(repo: string, title: string, body: string) {
    return this.req<{ number: number; html_url: string }>('POST', `/repos/${repo}/issues`, { title, body });
  }

  listPRs(repo: string, state: 'open' | 'closed' | 'all' = 'open') {
    return this.req<{ number: number; title: string; html_url: string; head: { ref: string }; merged_at: string | null; created_at: string; updated_at: string }[]>(
      'GET',
      `/repos/${repo}/pulls?state=${state}&per_page=30&sort=updated&direction=desc`,
    );
  }

  /** Create or update one file via the contents API (used for DECISIONS.md). */
  async putFile(repo: string, path: string, content: string, message: string, branch: string) {
    const existing = await this.getFile(repo, path, branch);
    if (existing?.text === content) return false;
    await this.req('PUT', `/repos/${repo}/contents/${path}`, {
      message,
      content: Buffer.from(content).toString('base64'),
      branch,
      ...(existing ? { sha: existing.sha } : {}),
    });
    return true;
  }
}
