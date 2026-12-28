#!/bin/sh
set -eu

usage() {
  cat >&2 <<'EOF'
usage:
  worktree.sh implement <name> [-a <action>] [-b <base-branch>] [-r <repo>]
  worktree.sh finish <name> [-r <repo>]
  worktree.sh review [-b <base-branch>] [-c <plan-stem> | -k <ticket-key>] [-o <output>] [-r <repo> [<context-repo>...]] [issue:review options...]
  worktree.sh link

<repo> is a path, or a folder name looked up under $WF_REPOS_DIR, then
$HOME/Apps, $HOME/Projects, $HOME/apps and $HOME/projects. When -r (or
--repos) is left out, it is the repository containing the current directory;
finish uses the main checkout instead, so it also works from inside a worktree.
<name> is the plan stem or ticket key the worktree is for. It becomes the
branch name and the worktree folder suffix, so it must not contain '/' or '..'.

implement creates <repo-parent>/<repo-name>-<name> as a worktree on a new branch
       named <name>, copies wf.config.* and verification.policy.json into it,
       creates the wf artifact folder, and installs dependencies. -a is the
       wf action (feature, fix or investigate) filled into the printed
       `wf issue` command; -b is the branch to cut from (default: the branch
       checked out in <repo>); -r or --repos names the repository. Flags may
       come before or after <name>.
finish moves the worktree's wf artifacts into the repo's artifact folder
       (it lists every colliding file and stops before moving or merging
       anything when one already exists), fetches origin and stops when the
       branch checked out in <repo> is behind its origin copy, notes files
       that branch and the worktree both changed, rebases the branch onto the branch checked out in <repo>, fast-forwards
       that branch to it, and removes the worktree and branch. Commit inside
       the worktree first. It also deletes the criteria copies in
       ~/.wf/<repo-name>-<name>-review/, folds the rest of that folder into the
       repo's artifact folder, and removes a leftover review worktree. When the
       worktree was already removed, only the artifacts are moved. A name that
       matches no worktree, branch or artifacts is an error.
review reviews the commits on the branch checked out in <repo> against its
       source branch (-b, default: whichever of origin/HEAD's branch,
       develop, main and master has the fewest commits between its tip and
       the branch; origin/<base> is preferred over a local copy) in a
       worktree at <repo-parent>/<repo-name>-<name>-review. wf writes the review
       artifacts to ~/.wf/<repo-name>-<name>-review/, and every top-level
       *review-criteria.md from ~/.wf/<repo-name>/ is copied there and listed
       as "criteria available:"; pick one with --criteria. The worktree is
       removed when the review ends and the absolute path of the review
       artifact is printed; finish folds the artifact folder into
       ~/.wf/<repo-name>/. -k passes a ticket key, so the artifact
       is <tracker>/<ticket-key>-review.<format>; -c names a custom plan
       stem, so the artifact is <plan-stem>-review.<format> as `wf issue -c`
       and `wf issue:commit` expect; with neither, -o names the output file
       (default: review-<branch>-review.<format>). The first value after -r
       is the repository under review; any further values are read-only
       context repositories passed to `wf issue:review -r`. Every other
       flag, before or after those, is passed to `wf issue:review` unchanged.
link   makes this script runnable as `worktree` by symlinking it to
       /usr/local/bin/worktree with sudo, creating the folder when missing.
EOF
  exit 2
}

fail() {
  echo "error: $1" >&2
  exit 1
}

repos_dirs() {
  case "${WF_REPOS_DIR:-}" in
    /*) echo "$WF_REPOS_DIR" ;;
    *)
      [ -z "${WF_REPOS_DIR:-}" ] || echo "warning: WF_REPOS_DIR is set to a relative path ('$WF_REPOS_DIR') and will be ignored; falling back to default repo directories. Set an absolute path." >&2
      echo "$HOME/Apps $HOME/Projects $HOME/apps $HOME/projects"
      ;;
  esac
}

resolve_repo() {
  token="$1"
  [ -n "$token" ] || token="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "not inside a repository; pass it with -r"
  if [ -d "$token" ]; then
    (cd "$token" && pwd -P)
    return
  fi
  bases="$(repos_dirs)"
  for base in $bases; do
    if [ -d "$base/$token" ]; then
      (cd "$base/$token" && pwd -P)
      return
    fi
  done
  fail "repository '$token' not found as a path or under: $bases"
}

main_checkout() {
  git worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p'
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
  wf issue --auto-pilot --no-branch --to commit $source_flag -a $action
EOF
}

assert_safe_name() {
  label="$1"
  value="$2"
  case "$value" in
    */* | -* | .. | *..*) fail "$label '$value' must not contain '/' or '..' or start with '-'; it becomes a folder and branch name" ;;
  esac
}

assert_known_action() {
  case "$1" in
    "" | feature | fix | investigate) ;;
    *) fail "unknown action '$1'; use feature, fix or investigate" ;;
  esac
}

implement() {
  action=""
  base=""
  repo_token=""
  name=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -a) [ $# -ge 2 ] || usage; action="$2"; shift 2 ;;
      -b) [ $# -ge 2 ] || usage; base="$2"; shift 2 ;;
      -r | --repos) [ $# -ge 2 ] || usage; repo_token="$2"; shift 2 ;;
      --repos=*) repo_token="${1#--repos=}"; shift ;;
      -*) usage ;;
      *) [ -z "$name" ] || usage; name="$1"; shift ;;
    esac
  done
  [ -n "$name" ] || usage
  assert_safe_name "name" "$name"
  assert_known_action "$action"
  repo="$(resolve_repo "$repo_token")"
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
  collisions="$(cd "$source_dir" && find . -type f | while read -r relative; do
    [ ! -e "$target_dir/${relative#./}" ] || echo "  $source_dir/${relative#./} -> $target_dir/${relative#./}"
  done)"
  [ -z "$collisions" ] || fail "artifact already exists, and finish never overwrites one; nothing was moved or merged.
Colliding files (moving from -> already in place):
$collisions
Compare each pair, delete or rename the copy you do not need, then rerun finish"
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

delete_review_criteria_copies() {
  dir="$1"
  [ -d "$dir" ] || return 0
  for file in "$dir"/*review-criteria.md; do
    [ -f "$file" ] || continue
    rm "$file"
    echo "deleted criteria copy: $file"
  done
}

fold_review_artifacts() {
  repo="$1"
  name="$2"
  review_artifacts="$(wf_home)/$(basename "$repo")-$name-review"
  review_worktree="$(dirname "$repo")/$(basename "$repo")-$name-review"
  delete_review_criteria_copies "$review_artifacts"
  move_artifacts "$review_artifacts" "$(wf_home)/$(basename "$repo")"
  [ -d "$review_worktree" ] || return 0
  git -C "$repo" worktree remove --force "$review_worktree"
  git -C "$repo" worktree prune
  echo "removed review worktree: $review_worktree"
}

assert_no_fold_collisions() {
  repo="$1"
  name="$2"
  artifacts="$3"
  [ ! -d "$artifacts" ] || assert_no_artifact_collisions "$artifacts" "$(wf_home)/$(basename "$repo")"
  review_artifacts="$(wf_home)/$(basename "$repo")-$name-review"
  if [ -d "$review_artifacts" ]; then
    delete_review_criteria_copies "$review_artifacts"
    assert_no_artifact_collisions "$review_artifacts" "$(wf_home)/$(basename "$repo")"
    [ ! -d "$artifacts" ] || assert_no_artifact_collisions "$review_artifacts" "$artifacts"
  fi
}

fetch_origin() {
  repo="$1"
  git -C "$repo" remote get-url origin >/dev/null 2>&1 || return 0
  echo "fetching origin"
  git -C "$repo" fetch origin || echo "warning: git fetch origin failed; checking against the last fetched state" >&2
}

assert_base_not_behind_origin() {
  repo="$1"
  base="$2"
  git -C "$repo" rev-parse -q --verify "refs/remotes/origin/$base" >/dev/null || return 0
  behind="$(git -C "$repo" rev-list --count "$base..origin/$base")"
  [ "$behind" -eq 0 ] || fail "$base is $behind commit(s) behind origin/$base; update it with: git -C $repo merge --ff-only origin/$base, then rerun finish"
}

warn_about_base_overlap() {
  repo="$1"
  base="$2"
  name="$3"
  fork="$(git -C "$repo" merge-base "$base" "$name")" || return 0
  branch_files="$(git -C "$repo" diff --name-only "$fork" "$name")"
  overlap="$(git -C "$repo" diff --name-only "$fork" "$base" | while read -r file; do
    printf '%s\n' "$branch_files" | grep -Fxq -- "$file" && echo "  $file" || true
  done)"
  [ -z "$overlap" ] || echo "note: $base changed these files since $name forked, and $name changes them too; the rebase may conflict:
$overlap" >&2
}

assert_finish_target_exists() {
  repo="$1"
  name="$2"
  worktree="$3"
  review_artifacts="$(wf_home)/$(basename "$repo")-$name-review"
  review_worktree="$(dirname "$repo")/$(basename "$repo")-$name-review"
  [ -d "$(wf_home)/$(basename "$worktree")" ] && return 0
  [ -d "$review_artifacts" ] && return 0
  [ -d "$review_worktree" ] && return 0
  [ -n "$(git -C "$repo" branch --list "$name")" ] && return 0
  fail "nothing to finish for '$name' in $repo: no worktree $worktree, branch, or artifacts. <name> is the plan stem or ticket key, without the repo prefix"
}

finish_removed_worktree() {
  repo="$1"
  name="$2"
  worktree="$3"
  assert_finish_target_exists "$repo" "$name" "$worktree"
  assert_no_fold_collisions "$repo" "$name" "$(wf_home)/$(basename "$worktree")"
  echo "worktree already removed: $worktree; moving artifacts only"
  move_artifacts "$(wf_home)/$(basename "$worktree")" "$(wf_home)/$(basename "$repo")"
  git -C "$repo" worktree prune
  fold_review_artifacts "$repo" "$name"
  [ -z "$(git -C "$repo" branch --list "$name")" ] || echo "branch $name still exists; delete it with: git -C $repo branch -d $name"
}

finish() {
  repo_token=""
  name=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -r | --repos) [ $# -ge 2 ] || usage; repo_token="$2"; shift 2 ;;
      --repos=*) repo_token="${1#--repos=}"; shift ;;
      -*) usage ;;
      *) [ -z "$name" ] || usage; name="$1"; shift ;;
    esac
  done
  [ -n "$name" ] || usage
  assert_safe_name "name" "$name"
  [ -n "$repo_token" ] || repo_token="$(main_checkout)"
  repo="$(resolve_repo "$repo_token")"
  worktree="$(dirname "$repo")/$(basename "$repo")-$name"

  if [ ! -d "$worktree" ]; then
    finish_removed_worktree "$repo" "$name" "$worktree"
    return
  fi
  [ -z "$(git -C "$worktree" status --porcelain)" ] || fail "worktree has uncommitted changes; commit them first (wf issue:commit)"
  [ -z "$(git -C "$repo" status --porcelain)" ] || fail "main checkout has uncommitted changes; commit or stash them before merging"

  base="$(git -C "$repo" symbolic-ref -q --short HEAD)" || fail "main checkout is on a detached HEAD; check out the branch to merge into"
  artifacts="$(wf_home)/$(basename "$worktree")"
  assert_no_fold_collisions "$repo" "$name" "$artifacts"
  fetch_origin "$repo"
  assert_base_not_behind_origin "$repo" "$base"
  warn_about_base_overlap "$repo" "$base" "$name"

  git -C "$worktree" rebase "$base" || fail "rebase onto $base hit conflicts; resolve them in $worktree (git rebase --continue), then rerun finish"
  git -C "$repo" merge --ff-only "$name" || fail "$base moved during the merge; rerun finish to rebase again"
  move_artifacts "$artifacts" "$(wf_home)/$(basename "$repo")"
  fold_review_artifacts "$repo" "$name"
  git -C "$repo" worktree remove "$worktree"
  git -C "$repo" branch -d "$name"
  echo "merged and removed: $name"
}

assert_worktree_absent() {
  worktree="$1"
  [ ! -e "$worktree" ] || fail "worktree folder already exists: $worktree; remove it with: git -C $2 worktree remove --force $worktree && rm -r $worktree"
}

remote_head_branch() {
  repo="$1"
  remote_head="$(git -C "$repo" symbolic-ref -q --short refs/remotes/origin/HEAD || true)"
  [ -n "$remote_head" ] || return 0
  git -C "$repo" rev-parse -q --verify "refs/remotes/$remote_head" >/dev/null || return 0
  echo "${remote_head#origin/}"
}

branch_ref_exists() {
  git -C "$1" rev-parse -q --verify "refs/heads/$2" >/dev/null \
    || git -C "$1" rev-parse -q --verify "refs/remotes/origin/$2" >/dev/null
}

detect_source_branch() {
  repo="$1"
  branch="$2"
  best=""
  best_distance=""
  for candidate in $(remote_head_branch "$repo") develop main master; do
    [ "$candidate" != "$branch" ] || continue
    branch_ref_exists "$repo" "$candidate" || continue
    distance="$(git -C "$repo" rev-list --count "$(resolve_base_ref "$repo" "$candidate")..$branch")"
    if [ -z "$best" ] || [ "$distance" -lt "$best_distance" ]; then
      best="$candidate"
      best_distance="$distance"
    fi
  done
  [ -n "$best" ] || fail "cannot detect the source branch; pass it with -b"
  echo "$best"
}

resolve_base_ref() {
  repo="$1"
  base="$2"
  if git -C "$repo" rev-parse -q --verify "refs/remotes/origin/$base" >/dev/null; then
    echo "origin/$base"
    return
  fi
  if git -C "$repo" rev-parse -q --verify "refs/heads/$base" >/dev/null; then
    echo "$base"
    return
  fi
  fail "source branch '$base' not found locally or on origin"
}

review_output_extension() {
  extension="md"
  while [ $# -gt 0 ]; do
    case "$1" in
      -f | --format) extension="${2:-md}"; shift ;;
      --format=*) extension="${1#--format=}" ;;
    esac
    shift
  done
  case "$extension" in
    yml) echo "yaml" ;;
    *) echo "$extension" ;;
  esac
}

stage_branch_changes() {
  worktree="$1"
  branch="$2"
  git -C "$worktree" restore --source="$branch" --staged --worktree -- :/
  [ -n "$(git -C "$worktree" diff --staged --name-only)" ] || fail "no changes between $3 and $branch to review"
}

remove_review_worktree() {
  repo="$1"
  worktree="$2"
  [ -d "$worktree" ] || return 0
  git -C "$repo" worktree remove --force "$worktree"
  git -C "$repo" worktree prune
  rm -rf "$worktree"
}

run_review_in_worktree() {
  worktree="$1"
  ticket="$2"
  output="$3"
  shift 3
  [ -z "$output" ] || set -- -o "$output" "$@"
  [ -z "$ticket" ] || set -- -k "$ticket" "$@"
  (cd "$worktree" && wf issue:review -s -r "$worktree" "$@")
}

find_ticket_artifact() {
  artifacts="$1"
  ticket="$2"
  find "$artifacts" -type f -name "$ticket-review.*" | grep -E '\-review\.[a-z]+$' | head -n 1
}

locate_review_artifact() {
  artifacts="$1"
  ticket="$2"
  output="$3"
  if [ -n "$output" ]; then
    echo "$artifacts/$output"
    return
  fi
  find_ticket_artifact "$artifacts" "$ticket"
}

review_worktree_path() {
  repo="$1"
  name="$2"
  echo "$(dirname "$repo")/$(basename "$repo")-$name-review"
}

copy_review_criteria() {
  source_dir="$1"
  target_dir="$2"
  for file in "$source_dir"/*review-criteria.md; do
    [ -f "$file" ] || continue
    cp "$file" "$target_dir/"
    echo "criteria available: $target_dir/$(basename "$file")"
  done
}

finish_repo_flag() {
  repo="$1"
  [ "$(main_checkout)" = "$repo" ] || echo " -r $(basename "$repo")"
}

review() {
  base=""
  plan=""
  ticket=""
  output=""
  repo_token=""
  remaining=$#
  while [ "$remaining" -gt 0 ]; do
    token="$1"
    shift
    remaining=$((remaining - 1))
    case "$token" in
      -b) [ "$remaining" -ge 1 ] || usage; base="$1"; shift; remaining=$((remaining - 1)) ;;
      -c) [ "$remaining" -ge 1 ] || usage; plan="$1"; shift; remaining=$((remaining - 1)) ;;
      -k) [ "$remaining" -ge 1 ] || usage; ticket="$1"; shift; remaining=$((remaining - 1)) ;;
      -o) [ "$remaining" -ge 1 ] || usage; output="$1"; shift; remaining=$((remaining - 1)) ;;
      -r | --repos | --repos=*)
        case "$token" in
          --repos=*) set -- "${token#--repos=}" "$@"; remaining=$((remaining + 1)) ;;
        esac
        [ "$remaining" -gt 0 ] || usage
        case "$1" in -*) usage ;; esac
        while [ "$remaining" -gt 0 ]; do
          case "$1" in -*) break ;; esac
          if [ -z "$repo_token" ]; then
            repo_token="$1"
          else
            set -- "$@" -r "$1"
          fi
          shift
          remaining=$((remaining - 1))
        done
        ;;
      *) set -- "$@" "$token" ;;
    esac
  done
  [ -z "$plan" ] || [ -z "$ticket" ] || fail "pass either -c <plan-stem> or -k <ticket-key>, not both"
  [ -z "$plan" ] || assert_safe_name "-c" "$plan"
  [ -z "$ticket" ] || assert_safe_name "-k" "$ticket"
  case "$output" in
    */* | *..*) fail "-o must be a plain file name in the artifact folder, without '/' or '..'" ;;
  esac
  command -v wf >/dev/null || fail "wf is not on PATH"
  repo="$(resolve_repo "$repo_token")"
  branch="$(git -C "$repo" branch --show-current)"
  [ -n "$branch" ] || fail "$repo is on a detached HEAD; check out the branch to review"
  [ -n "$base" ] || base="$(detect_source_branch "$repo" "$branch")"
  [ "$base" != "$branch" ] || fail "$repo is on its source branch '$base'; check out the branch to review or pass -b"
  base_ref="$(resolve_base_ref "$repo" "$base")"
  merge_base="$(git -C "$repo" merge-base "$base_ref" "$branch")" || fail "'$base' and '$branch' share no history"
  name="${ticket:-${plan:-$(echo "$branch" | tr '/' '-')}}"
  worktree="$(review_worktree_path "$repo" "$name")"
  artifacts="$(wf_home)/$(basename "$worktree")"
  [ -n "$output" ] || [ -n "$ticket" ] || output="${plan:-review-$name}-review.$(review_output_extension "$@")"
  assert_worktree_absent "$worktree" "$repo"
  [ -z "$(git -C "$repo" status --porcelain)" ] || echo "note: uncommitted changes in $repo are not part of the review" >&2

  echo "reviewing $branch against $base ($(git -C "$repo" rev-parse --short "$merge_base")..$branch)"
  mkdir -p "$(dirname "$worktree")"
  git -C "$repo" worktree add --detach "$worktree" "$merge_base"
  trap 'remove_review_worktree "$repo" "$worktree"' EXIT
  stage_branch_changes "$worktree" "$branch" "$base"
  copy_config_files "$repo" "$worktree"
  mkdir -p "$artifacts"
  copy_review_criteria "$(wf_home)/$(basename "$repo")" "$artifacts"
  install_dependencies "$worktree"

  run_review_in_worktree "$worktree" "$ticket" "$output" "$@" || fail "wf issue:review failed; see $artifacts"
  review_path="$(locate_review_artifact "$artifacts" "$ticket" "$output")"
  [ -n "$review_path" ] && [ -f "$review_path" ] || fail "wf issue:review produced no artifact under $artifacts"
  remove_review_worktree "$repo" "$worktree"
  trap - EXIT
  echo "to move it into $(wf_home)/$(basename "$repo")/, run: worktree finish $name$(finish_repo_flag "$repo")"
  echo "review artifact: $review_path"
}

link_command() {
  link_dir="/usr/local/bin"
  link="$link_dir/worktree"
  source="$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")"
  [ "$source" != "$link" ] || fail "already running from $link; run link from the original script"
  [ -x "$source" ] || chmod +x "$source"
  echo "linking $link -> $source (sudo may ask for your password)"
  sudo mkdir -p "$link_dir"
  sudo ln -sf "$source" "$link"
  echo "linked: $link"
}

[ $# -ge 1 ] || usage
command="$1"
shift
case "$command" in
  link) [ $# -eq 0 ] || usage; link_command ;;
  implement) implement "$@" ;;
  finish) finish "$@" ;;
  review) review "$@" ;;
  *) usage ;;
esac
