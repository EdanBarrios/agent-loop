// The critic's Bash guard (2.5.11): which shell commands may a wave's critic not run?
// Pure functions; scripts/critic-bash.js is the PreToolUse hook that claude/agents/loop-critic.md points at.
// A denylist, not an allowlist: critics write long compound read commands, and an allowlist would block honest reads.
// It blocks what changes the repository, GitHub or the project's packages, matched as commands: a grep pattern, a
// quoted string, a comment or heredoc text that only names such a command passes.
// It is a guard against mistakes, not a sandbox: a file redirect, `node -e`, `python3 -c`, a script file or a command
// name held in a variable is not looked into.
// Reads or writes: neither (text in, text out).

/**
 * @typedef {Object} SimpleCommand
 * @property {string[]} words     the command's words with quotes removed; a substitution is the text "$()"
 * @property {string[]} heredocs  the bodies of its heredocs
 */

const SUBSTITUTION = '$()'

/**
 * Split shell text into its simple commands, in order: across && || ; | & and newlines, inside ( ) and { }, and inside
 * $( ), backticks and <( ), also when those sit in double quotes. Comments, redirect targets and heredoc bodies are not
 * words. Text that ends inside a quote or a heredoc is read as if it were closed there.
 * @param {string} text
 * @returns {SimpleCommand[]}
 */
export function shellCommands(text) {
  /** @type {SimpleCommand[]} */
  const out = []
  scan(String(text), 0, false, out)
  return out
}

/**
 * Scan from `start`, up to the ")" that closes this level when `nested`; returns the index after what it read.
 * @param {string} src
 * @param {number} start
 * @param {boolean} nested
 * @param {SimpleCommand[]} out
 * @returns {number}
 */
function scan(src, start, nested, out) {
  let i = start
  /** @type {SimpleCommand} */
  let cmd = { words: [], heredocs: [] }
  /** @type {string|null} */
  let word = null
  let isTarget = false // the next word is a redirect's target
  /** @type {Array<{delim: string, tabs: boolean, cmd: SimpleCommand}>} */
  let pending = []

  const add = (/** @type {string} */ s) => {
    word = (word === null ? '' : word) + s
  }
  const endWord = () => {
    if (word === null) return
    if (isTarget) isTarget = false
    else cmd.words.push(word)
    word = null
  }
  const endCommand = () => {
    endWord()
    isTarget = false
    if (cmd.words.length > 0) out.push(cmd)
    cmd = { words: [], heredocs: [] }
  }
  // A number right before a redirect is its file descriptor, not a word.
  const beforeRedirect = () => {
    if (word !== null && /^\d+$/.test(word)) word = null
    else endWord()
  }
  // $( ), $(( )), ${ } and backticks, inside or outside double quotes. Returns false when src[i] starts none of them.
  const substitution = () => {
    if (src.startsWith('$((', i)) {
      const end = src.indexOf('))', i)
      add(SUBSTITUTION)
      i = end < 0 ? src.length : end + 2
    } else if (src.startsWith('$(', i)) {
      add(SUBSTITUTION)
      i = scan(src, i + 2, true, out)
    } else if (src.startsWith('${', i)) {
      let depth = 0
      let j = i + 1
      for (; j < src.length; j++) {
        if (src[j] === '{') depth++
        else if (src[j] === '}' && --depth === 0) break
      }
      add(src.slice(i, j + 1))
      i = j + 1
    } else if (src[i] === '`') {
      let j = i + 1
      while (j < src.length && src[j] !== '`') j += src[j] === '\\' ? 2 : 1
      add(SUBSTITUTION)
      out.push(...shellCommands(src.slice(i + 1, j).replace(/\\([`$\\])/g, '$1')))
      i = j + 1
    } else return false
    return true
  }
  const doubleQuoted = () => {
    add('')
    i++
    while (i < src.length && src[i] !== '"') {
      if (src[i] === '\\' && i + 1 < src.length) {
        if (src[i + 1] !== '\n') add(/["\\$`]/.test(src[i + 1]) ? src[i + 1] : src.slice(i, i + 2))
        i += 2
      } else if (!substitution()) add(src[i++])
    }
    i++
  }
  const heredocStart = () => {
    beforeRedirect()
    i += 2
    const tabs = src[i] === '-'
    if (tabs) i++
    while (src[i] === ' ' || src[i] === '\t') i++
    const m = /^(?:'[^']*'|"[^"]*"|\\.|[^\s;&|<>()'"\\])+/.exec(src.slice(i))
    if (!m) return
    i += m[0].length
    pending.push({ delim: m[0].replace(/['"\\]/g, ''), tabs, cmd })
  }
  const heredocBodies = () => {
    for (const h of pending) {
      const lines = []
      while (i < src.length) {
        const end = src.indexOf('\n', i)
        const line = src.slice(i, end < 0 ? src.length : end)
        i = end < 0 ? src.length : end + 1
        if ((h.tabs ? line.replace(/^\t+/, '') : line) === h.delim) break
        lines.push(line)
      }
      h.cmd.heredocs.push(lines.join('\n'))
    }
    pending = []
  }

  while (i < src.length) {
    const c = src[i]
    if (c === '\n') {
      endCommand()
      i++
      heredocBodies()
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
      i++
    } else if (c === '#' && word === null) {
      const end = src.indexOf('\n', i)
      i = end < 0 ? src.length : end
    } else if (c === '\\') {
      if (src[i + 1] !== '\n') add(src[i + 1] || '')
      i += 2
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1)
      add(src.slice(i + 1, end < 0 ? src.length : end))
      i = end < 0 ? src.length : end + 1
    } else if (c === '"') {
      doubleQuoted()
    } else if (c === '$' && src[i + 1] === "'") {
      const m = /^\$'((?:[^'\\]|\\[\s\S])*)'?/.exec(src.slice(i))
      add(m ? m[1] : '')
      i += m ? m[0].length : 2
    } else if (substitution()) {
      // read
    } else if (c === '<' && src.startsWith('<<<', i)) {
      beforeRedirect()
      isTarget = true
      i += 3
    } else if (c === '<' && src[i + 1] === '<') {
      heredocStart()
    } else if ((c === '<' || c === '>') && src[i + 1] === '(') {
      add(SUBSTITUTION)
      i = scan(src, i + 2, true, out)
    } else if (c === '<' || c === '>') {
      beforeRedirect()
      isTarget = true
      i++
      while (src[i] === '>' || src[i] === '&' || src[i] === '|') i++
    } else if (c === '&' && src[i + 1] === '>') {
      endWord()
      i++
    } else if (c === ';' || c === '|' || c === '&') {
      endCommand()
      i++
    } else if (c === ')') {
      endCommand()
      i++
      if (nested) return i
    } else if (c === '(') {
      if (word === null) {
        endCommand()
        i = scan(src, i + 1, true, out)
      } else if (src[i + 1] === ')') {
        endCommand() // name() { ...: a function, whose body is read as commands
        i += 2
      } else {
        i = scan(src, i + 1, true, []) // an array or a glob group: words, not commands
      }
    } else {
      add(c)
      i++
    }
  }
  endCommand()
  return i
}

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'coproc'])
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/
// Commands that run the command after them: the options that take a value, and the plain arguments before it.
/** @type {Record<string, {valued?: string[], args?: number}>} */
const WRAPPERS = {
  builtin: {},
  caffeinate: { valued: ['-t', '-w'] },
  command: {},
  env: { valued: ['-u', '-C', '--unset', '--chdir'] },
  exec: { valued: ['-a'] },
  gtimeout: { valued: ['-s', '-k', '--signal', '--kill-after'], args: 1 },
  nice: { valued: ['-n'] },
  nohup: {},
  'slot.sh': {},
  stdbuf: { valued: ['-i', '-o', '-e'] },
  sudo: { valued: ['-u', '-g'] },
  time: { valued: ['-f', '-o'] },
  timeout: { valued: ['-s', '-k', '--signal', '--kill-after'], args: 1 },
  xargs: { valued: ['-a', '-d', '-E', '-I', '-J', '-L', '-n', '-P', '-R', '-s'] },
}
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])

const baseName = (/** @type {string} */ w) => w.slice(w.lastIndexOf('/') + 1)

/**
 * The command a simple command runs, as [name, ...arguments]: keywords, assignments and wrappers are taken off.
 * @param {string[]} given
 * @returns {string[]}
 */
function commandOf(given) {
  let words = given
  while (words.length > 0) {
    const name = baseName(words[0])
    if (KEYWORDS.has(words[0]) || ASSIGNMENT.test(words[0])) {
      words = words.slice(1)
    } else if (Object.hasOwn(WRAPPERS, name)) {
      const { valued = [], args = 0 } = WRAPPERS[name]
      words = afterOptions(words.slice(1), valued).slice(args)
    } else {
      return [name, ...words.slice(1)]
    }
  }
  return []
}

/**
 * The words from the first one that is not an option (or an option's value) on.
 * @param {string[]} words
 * @param {string[]} valued  options whose value is the next word
 * @returns {string[]}
 */
function afterOptions(words, valued) {
  let i = 0
  while (i < words.length && words[i].startsWith('-')) {
    if (words[i] === '--') return words.slice(i + 1)
    i += valued.includes(words[i]) ? 2 : 1
  }
  return words.slice(i)
}

const GIT_VALUED = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source']
const GIT_WRITES = new Set(['commit', 'push', 'pull', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'restore', 'cherry-pick', 'revert', 'am', 'add', 'rm', 'mv'])
const APPLY_READS = new Set(['--check', '--stat', '--numstat', '--summary'])
const TAG_LISTS = /^(-l|--list|-n\d*|--(no-)?contains|--(no-)?merged|--points-at|--sort|--format|--column|-v|--verify)(=|$)/

/** @param {string[]} args @returns {string|null} what the git command changes with, or null */
function gitWrite(args) {
  const [sub, ...rest] = afterOptions(args, GIT_VALUED)
  if (GIT_WRITES.has(sub)) return `git ${sub}`
  if (sub === 'clean' && !rest.some((a) => a === '--dry-run' || /^-[a-zA-Z]*n/.test(a))) return 'git clean'
  if (sub === 'apply' && (rest.includes('--apply') || !rest.some((a) => APPLY_READS.has(a)))) return 'git apply'
  if (sub === 'stash' && !['list', 'show'].includes(rest[0])) return 'git stash'
  if (sub === 'tag' && rest.length > 0 && !rest.some((a) => TAG_LISTS.test(a))) return 'git tag'
  if (sub === 'worktree' && ['add', 'remove'].includes(rest[0])) return `git worktree ${rest[0]}`
  if (sub === 'branch' && rest.some((a) => a === '--delete' || /^-[afqrv]*[dD][afqrvdD]*$/.test(a))) return 'git branch -d'
  return null
}

const GH_WRITES = {
  pr: ['merge', 'edit', 'comment', 'review', 'close', 'create', 'ready', 'reopen', 'checkout', 'lock', 'unlock', 'update-branch', 'revert'],
  run: ['rerun', 'cancel', 'delete'],
  workflow: ['run', 'enable', 'disable'],
  issue: ['create', 'edit', 'comment', 'close', 'reopen', 'delete', 'lock', 'unlock', 'pin', 'unpin', 'transfer', 'develop'],
  release: ['create', 'edit', 'delete', 'upload', 'delete-asset'],
  label: ['create', 'edit', 'delete', 'clone'],
  secret: ['set', 'delete'],
  variable: ['set', 'delete'],
  cache: ['delete'],
  repo: ['create', 'edit', 'delete', 'fork', 'rename', 'sync', 'archive', 'unarchive', 'set-default'],
  gist: ['create', 'edit', 'delete', 'rename'],
}

/** @param {string[]} args @returns {string|null} */
function ghWrite(args) {
  const [group, ...afterGroup] = afterOptions(args, ['-R', '--repo'])
  if (group === 'api') return ghApiWrite(afterGroup)
  const [sub] = afterOptions(afterGroup, ['-R', '--repo'])
  return Object.hasOwn(GH_WRITES, group || '') && GH_WRITES[/** @type {'pr'} */ (group)].includes(sub) ? `gh ${group} ${sub}` : null
}

/**
 * gh api writes with a method other than GET or HEAD, and with fields when no method is given (gh then sends POST).
 * A GraphQL query is always sent as fields, so it counts as a read when its text is there and holds no mutation.
 * @param {string[]} args
 * @returns {string|null}
 */
function ghApiWrite(args) {
  let method = ''
  let input = false
  /** @type {string[]} */
  const fields = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    let m
    if (a === '-X' || a === '--method') method = args[++i] || ''
    else if ((m = /^(?:-X|--method=)(.+)$/.exec(a))) method = m[1]
    else if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field') fields.push(args[++i] || '')
    else if ((m = /^(?:-[fF]|--(?:raw-)?field=)(.+)$/.exec(a))) fields.push(m[1])
    else if (a === '--input' || a.startsWith('--input=')) input = true
  }
  if (args.includes('graphql')) {
    const hidden = fields.some((f) => /^query=(@|\$)/.test(f))
    return input || hidden || fields.some((f) => /\bmutation\b/.test(f)) ? 'gh api graphql with a mutation, or with a query the hook cannot see' : null
  }
  if (method) return /^(get|head)$/i.test(method) ? null : `gh api -X ${method}`
  return fields.length > 0 || input ? 'gh api with fields (sent as POST)' : null
}

const PACKAGE_VALUED = ['--prefix', '-C', '--dir', '--cwd', '--filter', '-F', '-w', '--workspace']
/** @type {Record<string, string[]>} */
const INSTALLS = {
  npm: ['install', 'i', 'in', 'add', 'ci', 'clean-install', 'install-test', 'it', 'install-ci-test', 'cit', 'update'],
  pnpm: ['install', 'i', 'add', 'update', 'up'],
  yarn: ['install', 'add', 'up', 'upgrade'],
  bun: ['install', 'i', 'add', 'update'],
  pip: ['install'],
  pip3: ['install'],
  pipx: ['install'],
  uv: ['add', 'sync', 'install'],
  poetry: ['add', 'install'],
  brew: ['install', 'reinstall', 'upgrade'],
  gem: ['install'],
  bundle: ['install'],
  cargo: ['add', 'install'],
  go: ['get', 'install'],
  apt: ['install'],
  'apt-get': ['install'],
}

/** @param {string} name @param {string[]} args @returns {string|null} */
function packageInstall(name, args) {
  if (/^python[\d.]*$/.test(name)) {
    const at = args.indexOf('-m')
    return at >= 0 && args[at + 1] === 'pip' ? packageInstall('pip', args.slice(at + 2)) : null
  }
  if (!Object.hasOwn(INSTALLS, name)) return null
  if (name === 'yarn' && args.length === 0) return 'yarn (an install)'
  let rest = afterOptions(args, PACKAGE_VALUED)
  if (name === 'uv' && (rest[0] === 'pip' || rest[0] === 'tool')) rest = rest.slice(1)
  return INSTALLS[name].includes(rest[0]) ? `${name} ${rest[0]}` : null
}

/**
 * The script a shell runs from its arguments (`bash -lc '...'`), or null.
 * @param {string[]} args
 * @returns {string|null}
 */
function inlineScript(args) {
  for (let i = 0; i < args.length && /^[-+]/.test(args[i]); i++) {
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[i])) return args[i + 1] === undefined ? null : args[i + 1]
    if (/^[-+][a-zA-Z]*o$/.test(args[i])) i++ // -o pipefail
  }
  return null
}

/** @param {string} text @returns {string|null} the first blocked command in the text, or null */
function blockedIn(text) {
  for (const { words, heredocs } of shellCommands(text)) {
    const [name, ...args] = commandOf(words)
    let hit = null
    if (name === 'git') hit = gitWrite(args)
    else if (name === 'gh') hit = ghWrite(args)
    else if (name === 'eval') hit = blockedIn(args.join(' '))
    else if (SHELLS.has(name)) {
      const script = inlineScript(args)
      for (const s of script === null ? heredocs : [script]) hit = hit || blockedIn(s)
    } else if (name) hit = packageInstall(name, args)
    if (hit) return hit
  }
  return null
}

/**
 * Why the critic may not run this Bash command, as one line, or null when it may.
 * @param {string} command
 * @returns {string|null}
 */
export function criticBashProblem(command) {
  const hit = blockedIn(command)
  return hit === null
    ? null
    : `critic-bash: blocked ${hit}: a critic changes nothing in the repository, on GitHub or in the installed packages. Read instead (git show, git diff, gh pr view, gh pr diff); do not try it another way.`
}
