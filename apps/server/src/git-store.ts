import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitCommitFileChange {
  path: string;
  status: "A" | "M" | "D";
  additions: number;
  deletions: number;
}

export interface GitCommitInfo {
  hash: string;
  short_hash: string;
  author: string;
  date: string;
  subject: string;
  parents?: string[];
  refs?: string[];
  files?: GitCommitFileChange[];
}

export interface GitCommitResult {
  commitHash: string;
  relPath: string;
}

type WorkspaceFileChange = { relPath: string; content: string | null };

export class GitWorkspaceStore {
  private readonly queues = new Map<string, Promise<void>>();

  private readonly deletingSpaces = new Set<string>();

  constructor(
    private readonly workspacesDir: string,
    private readonly spaceExists: (slug: string) => boolean = () => true
  ) {
    fs.mkdirSync(workspacesDir, { recursive: true });
  }

  private getRepoDir(spaceSlug: string): string {
    if (!/^[a-z0-9][a-z0-9-_]*$/.test(spaceSlug)) {
      throw new Error(`Invalid space slug: ${spaceSlug}`);
    }
    return path.join(this.workspacesDir, spaceSlug);
  }

  private async withSpaceLock<T>(spaceSlug: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(spaceSlug) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev.then(() => next);
    this.queues.set(spaceSlug, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      void chained.then(() => {
        if (this.queues.get(spaceSlug) === chained) {
          this.queues.delete(spaceSlug);
        }
      });
    }
  }

  private async git(repoDir: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
      cwd: repoDir,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return stdout;
  }

  private requireSpace(spaceSlug: string): void {
    if (this.deletingSpaces.has(spaceSlug) || !this.spaceExists(spaceSlug)) {
      throw new Error(`Workspace '${spaceSlug}' is unavailable or being deleted`);
    }
  }

  private existingRepo(spaceSlug: string): string {
    this.requireSpace(spaceSlug);
    const repoDir = this.getRepoDir(spaceSlug);
    if (!fs.existsSync(path.join(repoDir, ".git"))) {
      throw new Error(`No repository for workspace '${spaceSlug}'`);
    }
    return repoDir;
  }

  async ensureRepo(spaceSlug: string): Promise<string> {
    this.requireSpace(spaceSlug);
    return this.withSpaceLock(spaceSlug, async () => {
      this.requireSpace(spaceSlug);
      const repoDir = this.getRepoDir(spaceSlug);
      if (!fs.existsSync(path.join(repoDir, ".git"))) {
        fs.mkdirSync(repoDir, { recursive: true });
        await this.git(repoDir, ["init", "-b", "main"]);
        await this.git(repoDir, ["config", "user.name", "Tachikoma Hub"]);
        await this.git(repoDir, ["config", "user.email", "tachikoma@local"]);
        fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
        fs.mkdirSync(path.join(repoDir, "handoffs"), { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, "README.md"),
          `# Tachikoma Space: ${spaceSlug}\n\nGit-backed knowledge, contracts, and handoffs managed by Tachikoma Hub.\n`,
          "utf8"
        );
        await this.git(repoDir, ["add", "."]);
        await this.git(repoDir, ["commit", "-m", `chore: initialize space ${spaceSlug}`]);
      }
      return repoDir;
    });
  }

  private safeJoin(
    repoDir: string,
    relPath: string,
    allowedSubtrees: Array<"docs" | "handoffs"> = ["docs", "handoffs"]
  ): string {
    const normalized = path.posix.normalize(relPath.replace(/\\/g, "/")).replace(/^\/+/, "");
    if (
      !normalized ||
      normalized.startsWith("..") ||
      normalized.includes("/../") ||
      path.isAbsolute(normalized)
    ) {
      throw new Error(`Forbidden relative path: ${relPath}`);
    }
    if (!allowedSubtrees.some((sub) => normalized.startsWith(`${sub}/`))) {
      throw new Error(
        `Path '${normalized}' must reside under ${allowedSubtrees.map((s) => `${s}/`).join(" or ")}`
      );
    }
    const resolvedRoot = fs.existsSync(repoDir) ? fs.realpathSync(repoDir) : path.resolve(repoDir);
    const full = path.resolve(resolvedRoot, normalized);
    if (!full.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Path escapes workspace root: ${relPath}`);
    }

    // Reject symlinks anywhere along existing path segments under repoDir
    let cursor = resolvedRoot;
    for (const segment of normalized.split("/")) {
      cursor = path.join(cursor, segment);
      if (fs.existsSync(cursor)) {
        const stat = fs.lstatSync(cursor);
        if (stat.isSymbolicLink()) {
          throw new Error(`Symlink forbidden inside workspace store: ${relPath}`);
        }
      }
    }
    return full;
  }

  writeFileAndCommit(
    spaceSlug: string,
    relPath: string,
    content: string,
    agentName: string,
    commitMessage: string
  ): Promise<{ commitHash: string; relPath: string }> {
    return this.writeFilesAndCommit(spaceSlug, [{ relPath, content }], agentName, commitMessage);
  }

  writeFilesAndCommit(
    spaceSlug: string, files: WorkspaceFileChange[], agentName: string, commitMessage: string
  ): Promise<GitCommitResult>;
  writeFilesAndCommit<T>(
    spaceSlug: string, files: WorkspaceFileChange[], agentName: string, commitMessage: string,
    afterCommit: (result: GitCommitResult) => T
  ): Promise<T>;
  async writeFilesAndCommit<T>(
    spaceSlug: string,
    files: WorkspaceFileChange[],
    agentName: string,
    commitMessage: string,
    afterCommit?: (result: GitCommitResult) => T
  ): Promise<GitCommitResult | T> {
    if (!files.length) throw new Error("A commit requires at least one file");
    this.requireSpace(spaceSlug);
    return this.withSpaceLock(spaceSlug, async () => {
      const repoDir = this.existingRepo(spaceSlug);
      const entries = files.map(({ relPath, content }) => {
        const cleanRel = path.posix.normalize(relPath).replace(/^\/+/, "");
        return { cleanRel, fullPath: this.safeJoin(repoDir, cleanRel), content };
      });
      for (const { fullPath, content } of entries) {
        if (content === null) {
          fs.rmSync(fullPath, { force: true });
          continue;
        }
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, "utf8");
      }

      const paths = entries.map((e) => e.cleanRel);
      await this.git(repoDir, ["add", "-A", "--", ...paths]);
      const status = (await this.git(repoDir, ["status", "--porcelain", "--", ...paths])).trim();
      if (status) {
        const author = `${agentName} <${agentName}@tachikoma.local>`;
        await this.git(repoDir, ["commit", "--author", author, "-m", commitMessage, "--", ...paths]);
      }
      const commitHash = (await this.git(repoDir, ["rev-parse", "HEAD"])).trim();
      // Complete indexing before releasing the lock to a queued workspace deletion.
      const result = { commitHash, relPath: paths[0]! };
      return afterCommit ? afterCommit(result) : result;
    });
  }

  deleteFileAndCommit(
    spaceSlug: string,
    relPath: string,
    agentName: string,
    commitMessage: string
  ): Promise<{ commitHash: string }> {
    return this.writeFilesAndCommit(spaceSlug, [{ relPath, content: null }], agentName, commitMessage);
  }

  async getFileLog(
    spaceSlug: string,
    relPath?: string,
    limit = 30
  ): Promise<GitCommitInfo[]> {
    const repoDir = this.existingRepo(spaceSlug);
    const safeLimit = Math.min(Math.max(limit, 1), 120);
    const args = [
      "-c",
      "core.quotePath=false",
      "log",
      `-${safeLimit}`,
      "--format=__COMMIT__%x1f%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%aI%x1f%s",
      "--numstat",
      "--summary",
    ];
    if (relPath) {
      args.push("--", path.posix.normalize(relPath).replace(/^\/+/, ""));
    }
    try {
      const out = await this.git(repoDir, args);
      const commits: Array<GitCommitInfo & { _fileMap: Map<string, GitCommitFileChange> }> = [];
      let current: (GitCommitInfo & { _fileMap: Map<string, GitCommitFileChange> }) | null = null;

      for (const rawLine of out.split("\n")) {
        if (rawLine.startsWith("__COMMIT__\x1f")) {
          const [, hash, short_hash, parentsRaw, refsRaw, author, date, subject] =
            rawLine.split("\x1f");
          current = {
            hash: hash ?? "",
            short_hash: short_hash ?? "",
            author: author ?? "",
            date: date ?? "",
            subject: subject ?? "",
            parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [],
            refs: refsRaw
              ? refsRaw
                  .split(",")
                  .map((r) => r.trim())
                  .filter(Boolean)
              : [],
            files: [],
            _fileMap: new Map(),
          };
          commits.push(current);
          continue;
        }
        if (!current || !rawLine.trim()) continue;

        const statMatch = rawLine.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
        if (statMatch) {
          const filePath = statMatch[3]!.trim();
          current._fileMap.set(filePath, {
            path: filePath,
            status: "M",
            additions: statMatch[1] === "-" ? 0 : Number(statMatch[1]),
            deletions: statMatch[2] === "-" ? 0 : Number(statMatch[2]),
          });
          continue;
        }

        const modeMatch = rawLine.match(/^\s*(create|delete)\s+mode\s+\d+\s+(.+)$/);
        if (modeMatch) {
          const filePath = modeMatch[2]!.trim();
          const entry = current._fileMap.get(filePath);
          const status = modeMatch[1] === "create" ? "A" : "D";
          if (entry) {
            entry.status = status;
          } else {
            current._fileMap.set(filePath, {
              path: filePath,
              status,
              additions: 0,
              deletions: 0,
            });
          }
        }
      }

      return commits.map(({ _fileMap, ...rest }) => {
        const allFiles = [..._fileMap.values()];
        const files =
          allFiles.length > 1
            ? allFiles.filter((f) => f.path !== "handoffs/LATEST.md")
            : allFiles;
        return { ...rest, files };
      });
    } catch {
      return [];
    }
  }

  async getDiff(
    spaceSlug: string,
    commitHash: string,
    relPath?: string
  ): Promise<string> {
    if (!/^[0-9a-f]{6,40}$/i.test(commitHash)) {
      throw new Error("Invalid commit hash");
    }
    const repoDir = this.existingRepo(spaceSlug);
    const args = ["show", "--format=", "--unified=3", commitHash];
    if (relPath) {
      args.push("--", path.posix.normalize(relPath).replace(/^\/+/, ""));
    }
    return this.git(repoDir, args);
  }

  async getFileAtCommit(
    spaceSlug: string,
    commitHash: string,
    relPath: string
  ): Promise<string> {
    if (!/^[0-9a-f]{6,40}$/i.test(commitHash)) {
      throw new Error("Invalid commit hash");
    }
    const repoDir = this.existingRepo(spaceSlug);
    const cleanRel = path.posix.normalize(relPath).replace(/^\/+/, "");
    return this.git(repoDir, ["show", `${commitHash}:${cleanRel}`]);
  }

  async restoreFileFromCommit(
    spaceSlug: string,
    commitHash: string,
    relPath: string,
    actorName = "admin"
  ): Promise<{ commitHash: string; content: string }> {
    const content = await this.getFileAtCommit(spaceSlug, commitHash, relPath);
    const res = await this.writeFileAndCommit(
      spaceSlug,
      relPath,
      content,
      actorName,
      `revert: restore ${relPath} to ${commitHash.slice(0, 7)}`
    );
    return { commitHash: res.commitHash, content };
  }

  async pushToRemote(spaceSlug: string, remoteUrl: string): Promise<string> {
    if (!remoteUrl.trim()) {
      throw new Error("No backup remote URL configured for this space");
    }
    this.requireSpace(spaceSlug);
    return this.withSpaceLock(spaceSlug, async () => {
      const repoDir = this.existingRepo(spaceSlug);
      const remotes = (await this.git(repoDir, ["remote"])).trim().split("\n");
      if (remotes.includes("backup")) {
        await this.git(repoDir, ["remote", "set-url", "backup", remoteUrl.trim()]);
      } else {
        await this.git(repoDir, ["remote", "add", "backup", remoteUrl.trim()]);
      }
      return this.git(repoDir, ["push", "-u", "backup", "main"]);
    });
  }

  async deleteRepo(spaceSlug: string, onDelete?: () => void): Promise<void> {
    this.requireSpace(spaceSlug);
    this.deletingSpaces.add(spaceSlug);
    try {
      await this.withSpaceLock(spaceSlug, async () => {
        const repoDir = this.getRepoDir(spaceSlug);
        fs.rmSync(repoDir, { recursive: true, force: true });
        onDelete?.();
      });
    } finally {
      this.deletingSpaces.delete(spaceSlug);
    }
  }
}
