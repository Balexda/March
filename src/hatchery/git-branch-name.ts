/**
 * Git branch names, for a name that ends up in a prompt or on a command line.
 * Pure: nothing here spawns Git.
 */

/** GitHub refuses a ref name longer than this many bytes. */
const MAX_BRANCH_NAME_BYTES = 255;

/** The characters Git reserves in a ref name, besides control characters and space. */
const RESERVED = "~^:?*[\\";

/**
 * Whether `name` is a branch name Git accepts: the rules of
 * `git check-ref-format --branch`, plus the 255-byte limit. Any other
 * character is allowed, so `release/été` and `fix/$(x)` are both names.
 * Quote the name wherever it is rendered (see {@link shellArgument}).
 */
export function isGitBranchName(name: string): boolean {
  if (name.length === 0 || Buffer.byteLength(name) > MAX_BRANCH_NAME_BYTES) return false;
  // `--branch` refuses an option look-alike and the name of the symbolic ref.
  if (name.startsWith("-") || name === "HEAD" || name === "@") return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || RESERVED.includes(name[i]!)) return false;
  }
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/** The message for a pull request base branch that {@link isGitBranchName} refuses. */
export const INVALID_BASE_BRANCH =
  "baseBranch must be a valid Git branch name (the rules of `git check-ref-format --branch`, at most 255 bytes).";

/** `value` as one POSIX shell argument: bare when it is plain, single-quoted otherwise. */
export function shellArgument(value: string): string {
  return /^[A-Za-z0-9._/-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * `text` as Markdown inline code. The fence is one backtick longer than the
 * longest run inside, so a name that holds a backtick cannot close it.
 */
export function inlineCode(text: string): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}
