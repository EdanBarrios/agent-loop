import { describe, expect, it } from 'vitest';
import { criticBashProblem, shellCommands } from './criticbash.js';

// The critic's Bash guard (2.5.11). Every blocked command below has a control beside it that is allowed: the same
// program reading, or the same words where they are text and not a command. The commands are made up.

const words = (text: string) => shellCommands(text).map((c) => c.words);

describe('shellCommands: simple commands with quotes removed', () => {
  it('splits on every separator and newline', () => {
    expect(words('a 1 && b 2 || c; d | e & f\ng |& h')).toEqual([['a', '1'], ['b', '2'], ['c'], ['d'], ['e'], ['f'], ['g'], ['h']]);
  });

  it('keeps a quoted string as one word, whatever it holds', () => {
    expect(words(`grep -n 'x && git push; y' "a | b" c\\ d`)).toEqual([['grep', '-n', 'x && git push; y', 'a | b', 'c d']]);
    expect(words(`printf $'a\\'b; c' d`)).toEqual([['printf', `a\\'b; c`, 'd']]);
    expect(words(`"git" pu''sh`)).toEqual([['git', 'push']]);
  });

  it('reads inside subshells, groups and substitutions, also in double quotes', () => {
    expect(words('(a; b) && { c; }')).toEqual([['a'], ['b'], ['{', 'c'], ['}']]);
    expect(words('x "$(y 1)" `z 2` <(w 3)')).toEqual([['y', '1'], ['z', '2'], ['w', '3'], ['x', '$()', '$()', '$()']]);
    expect(words('echo $((1 + 2)) ${A:-b c} d')).toEqual([['echo', '$()', '${A:-b c}', 'd']]);
    expect(words(`echo '$(git push)'`)).toEqual([['echo', '$(git push)']]);
  });

  it('leaves out comments, redirects and their targets', () => {
    expect(words('a b#c # d; e\nf')).toEqual([['a', 'b#c'], ['f']]);
    expect(words('a >out 2>&1 <in >>log 2>/dev/null &>all b <<<"text" c')).toEqual([['a', 'b', 'c']]);
  });

  it('keeps heredoc text apart from the commands around it', () => {
    const text = `cat <<'EOF' > f; b\ngit push\nEOF\nc <<-X\n\tgit push\n\tX\nd`;
    expect(shellCommands(text)).toEqual([
      { words: ['cat'], heredocs: ['git push'] },
      { words: ['b'], heredocs: [] },
      { words: ['c'], heredocs: ['\tgit push'] },
      { words: ['d'], heredocs: [] },
    ]);
  });

  it('reads text cut off inside a quote, a heredoc or a substitution without failing', () => {
    expect(words(`a; grep 'git push`)).toEqual([['a'], ['grep', 'git push']]);
    expect(words('a "$(b')).toEqual([['b'], ['a', '$()']]);
    expect(words('a <<EOF\ngit push')).toEqual([['a']]);
    expect(words('')).toEqual([]);
  });
});

describe('criticBashProblem: git', () => {
  it.each([
    'git commit -m x',
    'git push',
    'git push origin HEAD',
    'git merge origin/trunk',
    'git rebase origin/trunk',
    'git reset --hard',
    'git checkout feature',
    'git switch feature',
    'git restore .',
    'git stash',
    'git stash pop',
    'git clean -fd',
    'git tag v1',
    'git tag -d v1',
    'git worktree add /x -b y',
    'git worktree remove /x',
    'git branch -d x',
    'git branch -D x',
    'git branch --delete x',
    'git branch -rd origin/x',
    'git pull --ff-only',
    'git cherry-pick abc1234',
    'git revert abc1234',
    'git am x.patch',
    'git apply x.patch',
    'git add -A',
    'git rm a.txt',
    'git mv a b',
    'git -C /repo push',
    'git -c user.name=x --no-pager commit -m y',
  ])('blocks %s', (command) => {
    expect(criticBashProblem(command)).toMatch(/^critic-bash: blocked git [^\n]*$/);
  });

  it.each([
    'git fetch origin',
    'git fetch origin pull/7/head:refs/remotes/pr/7',
    'git status --short',
    'git merge-base --is-ancestor a b',
    'git merge-tree --write-tree a b',
    'git worktree list --porcelain',
    'git branch --show-current',
    'git branch -r --contains abc1234',
    'git branch --sort -committerdate',
    'git clean -n',
    'git clean -d --dry-run',
    'git apply --stat x.patch',
    'git apply --check x.patch',
    'git stash list',
    'git tag',
    'git tag -l "v*"',
    'git tag --points-at HEAD',
    'git -C /repo log --oneline -5',
    'git show HEAD:package.json',
    'git diff a..b -- push commit',
    'git log --grep "git push"',
    'git archive HEAD | tar -x -C /tmp/tree',
  ])('allows %s', (command) => {
    expect(criticBashProblem(command)).toBeNull();
  });
});

describe('criticBashProblem: gh', () => {
  it.each([
    'gh pr merge 7 --merge',
    'gh pr merge --help',
    'gh pr edit 7 --body x',
    'gh pr comment 7 --body x',
    'gh pr review 7 --approve',
    'gh pr close 7',
    'gh pr create --title x',
    'gh pr ready 7',
    'gh pr reopen 7',
    'gh -R o/r pr merge 7',
    'gh pr --repo o/r merge 7',
    'gh api -X DELETE repos/o/r/git/refs/heads/x',
    'gh api repos/o/r/issues/7/comments --method=POST',
    'gh api repos/o/r/issues/7/comments -f body=x',
    'gh api repos/o/r/issues/7/comments --input body.json',
    `gh api graphql -f query='mutation { closePullRequest(input: {}) { clientMutationId } }'`,
    'gh api graphql -F query=@change.graphql',
    'gh run rerun 9',
    'gh run cancel 9',
    'gh run delete 9',
    'gh workflow run check.yml',
    'gh workflow disable check.yml',
    'gh pr checkout 7',
    'gh pr lock 7',
    'gh pr update-branch 7',
    'gh issue create --title x',
    'gh issue comment 7 --body x',
    'gh issue close 7',
    'gh release create v1',
    'gh label create x',
    'gh secret set X',
    'gh variable set X',
    'gh cache delete --all',
    'gh repo edit --visibility private',
    'gh gist create f',
  ])('blocks %s', (command) => {
    expect(criticBashProblem(command)).toMatch(/^critic-bash: blocked gh [^\n]*$/);
  });

  it.each([
    'gh pr view 7 --json headRefOid -q .headRefOid',
    'gh pr diff 7',
    'gh pr checks 7',
    'gh pr list --head merge',
    'gh -R o/r pr view 7',
    'gh api repos/o/r/pulls/7/comments --jq ".[].body"',
    'gh api -X GET search/issues -f q=x',
    `gh api graphql -f query='query { viewer { login } }'`,
    'gh run view 9 --log-failed',
    'gh run list --commit abc1234',
    'gh workflow view check.yml',
    'gh issue view 7 --comments',
    'gh issue list --label create',
    'gh release view v1',
    'gh label list',
    'gh secret list',
    'gh cache list',
    'gh repo view o/r --json visibility',
  ])('allows %s', (command) => {
    expect(criticBashProblem(command)).toBeNull();
  });
});

describe('criticBashProblem: package installs', () => {
  it.each([
    'npm install',
    'npm ci',
    'npm --prefix web i left-pad',
    'pnpm add x',
    'yarn',
    'yarn add x',
    'bun install',
    'pip install x',
    'python3 -m pip install x',
    'uv pip install x',
    'uv sync',
    'brew install jq',
    'sudo apt-get install jq',
    'cargo install x',
  ])('blocks %s', (command) => {
    expect(criticBashProblem(command)).toMatch(/^critic-bash: blocked [^\n]*$/);
  });

  it.each(['npm ls', 'npm view x version', 'npm run check:syntax', 'yarn --version', 'pip show x', 'python3 -m json.tool f', 'python3 -c "print(1)"', 'uv --version', 'brew list'])('allows %s', (command) => {
    expect(criticBashProblem(command)).toBeNull();
  });
});

describe('criticBashProblem: the command anywhere in a compound line', () => {
  it.each([
    ['after &&', 'cd /repo && git push'],
    ['after a newline', 'git status\ngit push'],
    ['in a loop', 'for b in a c; do git branch -D $b; done'],
    ['in a condition', 'if ! git checkout x; then echo no; fi'],
    ['in a subshell', '(cd /repo; git stash)'],
    ['in a substitution inside quotes', 'echo "$(git commit -m x)"'],
    ['in backticks', 'echo `git push`'],
    ['after an assignment', 'GIT_EDITOR=true git rebase x'],
    ['behind timeout', 'timeout -k 5 60 git push'],
    ['behind xargs', 'echo 7 | xargs -n 1 gh pr close'],
    ['behind the slot wrapper', 'SLOT_MAX=2 /repo/.claude/slot.sh npm ci'],
    ['in a shell script argument', `bash -euo pipefail -c 'cd /repo && git push'`],
    ['in a heredoc fed to a shell', "bash <<'EOF'\ngit push\nEOF"],
    ['in eval', 'eval "git push"'],
    ['by its full path', '/usr/bin/git push'],
    ['after a heredoc', 'cat <<EOF\ntext\nEOF\ngit push'],
  ])('blocks one %s', (_where, command) => {
    expect(criticBashProblem(command)).toMatch(/^critic-bash: blocked /);
  });

  it.each([
    ['a grep pattern', `grep -rn "git push\\|gh pr merge\\|npm ci" claude scripts`],
    ['a pattern with separators', `gh run view 9 --log | grep -v 'x; git push && npm ci' | head`],
    ['heredoc text', "cat > /tmp/note.md <<'EOF'\ngit push\ngh pr merge 7\nEOF"],
    ['a comment', 'git status # then git push'],
    ['echoed text', 'echo git push; echo "gh pr merge"'],
    ['a file name', 'cat docs/git push'],
    ['a shell that runs a read', `bash -c 'git log -3'`],
    ['a wrapper around a read', 'timeout 60 git fetch origin'],
    ['command -v', 'command -v git gh'],
    ['temporary files', 'd=$(mktemp -d) && mkdir -p "$d/a" && git show HEAD:a > "$d/a/b" && rm -r "$d"'],
  ])('allows it as %s', (_what, command) => {
    expect(criticBashProblem(command)).toBeNull();
  });

  it('gives one line that names the command and says not to go around it', () => {
    const reason = criticBashProblem('cd /repo && git push origin x');
    expect(reason).toContain('blocked git push:');
    expect(reason).toContain('do not try it another way');
    expect(reason).not.toContain('\n');
  });
});
