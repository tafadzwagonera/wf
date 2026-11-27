#!/bin/sh
set -eu

usage() {
  cat >&2 <<'EOF'
usage:
  wf-worktree.sh start [-a <action>] [-b <base-branch>] <repo> <name>
  wf-worktree.sh finish <repo> <name>

<repo> is a path, or a folder name looked up under $WF_REPOS_DIR, then
$HOME/Apps, $HOME/Projects, $HOME/apps and $HOME/projects.
<name> is the plan stem or ticket key the worktree is for. It becomes the
branch name and the worktree folder suffix.

start  creates <repo-parent>/<repo-name>-<name> as a worktree on a new branch
       named <name>, copies wf.config.* and verification.policy.json into it,
       creates the wf artifact folder, and installs dependencies. -a is the
       wf action (feature, fix or investigate) filled into the printed
       `wf issue` command; -b is the branch to cut from (default: the branch
       checked out in <repo>).
finish moves the worktree's wf artifacts into the repo's artifact folder,
       merges the branch into the branch checked out in <repo>, and removes
       the worktree and branch. Commit inside the worktree first. When the
       worktree was already removed, only the artifacts are moved.
EOF
  exit 2
}

fail() {
  echo "error: $1" >&2
  exit 1
}

resolve_repo() {
  token="$1"
  if [ -d "$token" ]; then
    (cd "$token" && pwd -P)
    return
  fi
  if [ -n "${WF_REPOS_DIR:-}" ]; then
    bases="$WF_REPOS_DIR"
  else
    bases="$HOME/Apps $HOME/Projects $HOME/apps $HOME/projects"
  fi
  for base in $bases; do
    if [ -d "$base/$token" ]; then
      (cd "$base/$token" && pwd -P)
      return
    fi
  done
  fail "repository '$token' not found as a path or under: $bases"
}

wf_home() {
  case "${WF_HOME:-}" in
    /*) echo "$WF_HOME" ;;
    *) echo "$HOME/.wf" ;;
  esac
}

install_dependencies() {
  dir="$1"
  [ -f "$dir/package.json" ] || return 0
  if [ -f "$dir/bun.lockb" ] || [ -f "$dir/bun.lock" ]; then manager="bun install"
  elif [ -f "$dir/pnpm-lock.yaml" ]; then manager="pnpm install"
  elif [ -f "$dir/yarn.lock" ]; then manager="yarn install"
  else manager="npm install"
  fi
  echo "installing dependencies with: $manager"
  (cd "$dir" && $manager)
}

warn_about_hooks_path() {
  repo="$1"
  hooks_path="$(git -C "$repo" config --local --get core.hooksPath || true)"
  [ -n "$hooks_path" ] || return 0
  echo "warning: core.hooksPath is set to '$hooks_path' in $repo; lefthook refuses to install inside a worktree while it is set." >&2
  echo "         clear it with: git -C $repo config --unset-all --local core.hooksPath" >&2
}

copy_config_files() {
  repo="$1"
  worktree="$2"
  for file in "$repo"/wf.config.* "$repo/verification.policy.json"; do
    [ -f "$file" ] || continue
    cp "$file" "$worktree/"
    echo "copied: $(basename "$file")"
  done
}

print_next_steps() {
  worktree="$1"
  repo_artifacts="$2"
  name="$3"
  action="${4:-<action>}"
  if [ -f "$repo_artifacts/$name.md" ]; then
    source_flag="-c $repo_artifacts/$name.md"
  else
    source_flag="-k $name"
  fi
  cat <<EOF

worktree ready: $worktree
next:
  cd $worktree
  wf issue $source_flag -a $action --no-branch --to review
EOF
}

assert_known_action() {
  case "$1" in
    "" | feature | fix | investigate) ;;
    *) fail "unknown action '$1'; use feature, fix or investigate" ;;
  esac
}

start() {
  action=""
  base=""
  while getopts "a:b:" option; do
    case "$option" in
      a) action="$OPTARG" ;;
      b) base="$OPTARG" ;;
      *) usage ;;
    esac
  done
  shift $((OPTIND - 1))
  [ $# -eq 2 ] || usage
  assert_known_action "$action"
  repo="$(resolve_repo "$1")"
  name="$2"
  [ -n "$base" ] || base="$(git -C "$repo" branch --show-current)"
  [ -n "$base" ] || fail "cannot detect the base branch; pass it with -b"
  worktree="$(dirname "$repo")/$(basename "$repo")-$name"
  artifacts="$(wf_home)/$(basename "$worktree")"

  [ ! -e "$worktree" ] || fail "worktree folder already exists: $worktree"
  warn_about_hooks_path "$repo"

  git -C "$repo" worktree add "$worktree" -b "$name" "$base"
  copy_config_files "$repo" "$worktree"
  mkdir -p "$artifacts"
  echo "artifact folder: $artifacts"
  install_dependencies "$worktree"
  print_next_steps "$worktree" "$(wf_home)/$(basename "$repo")" "$name" "$action"
}

assert_no_artifact_collisions() {
  source_dir="$1"
  target_dir="$2"
  (cd "$source_dir" && find . -type f) | while read -r relative; do
    [ ! -e "$target_dir/$relative" ] || fail "artifact already exists: $target_dir/$relative"
  done
}

move_artifacts() {
  source_dir="$1"
  target_dir="$2"
  [ -d "$source_dir" ] || return 0
  assert_no_artifact_collisions "$source_dir" "$target_dir"
  (cd "$source_dir" && find . -type f) | while read -r relative; do
    mkdir -p "$target_dir/$(dirname "$relative")"
    mv "$source_dir/$relative" "$target_dir/$relative"
    echo "moved: $relative -> $target_dir/"
  done
  rm -r "$source_dir"
}

finish_removed_worktree() {
  repo="$1"
  name="$2"
  worktree="$3"
  echo "worktree already removed: $worktree; moving artifacts only"
  move_artifacts "$(wf_home)/$(basename "$worktree")" "$(wf_home)/$(basename "$repo")"
  git -C "$repo" worktree prune
  [ -z "$(git -C "$repo" branch --list "$name")" ] || echo "branch $name still exists; delete it with: git -C $repo branch -d $name"
}

finish() {
  repo="$(resolve_repo "$1")"
  name="$2"
  worktree="$(dirname "$repo")/$(basename "$repo")-$name"

  if [ ! -d "$worktree" ]; then
    finish_removed_worktree "$repo" "$name" "$worktree"
    return
  fi
  [ -z "$(git -C "$worktree" status --porcelain)" ] || fail "worktree has uncommitted changes; commit them first (wf issue:commit)"
  [ -z "$(git -C "$repo" status --porcelain)" ] || fail "main checkout has uncommitted changes; commit or stash them before merging"

  move_artifacts "$(wf_home)/$(basename "$worktree")" "$(wf_home)/$(basename "$repo")"
  git -C "$repo" merge "$name"
  git -C "$repo" worktree remove "$worktree"
  git -C "$repo" branch -d "$name"
  echo "merged and removed: $name"
}

[ $# -ge 3 ] || usage
command="$1"
shift
case "$command" in
  start) start "$@" ;;
  finish) [ $# -eq 2 ] || usage; finish "$@" ;;
  *) usage ;;
esac
