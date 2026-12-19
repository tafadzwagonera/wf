#!/usr/bin/env bash
set -euo pipefail

scriptDir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
skillContentDir="$scriptDir/../skills/content"
markerDir="$HOME/.claude/skill-gate-markers"
requiredSkills=("coding-style" "test-driven-development")
frontendRequiredSkills=("nuxt")
reactRequiredSkills=("react")
uxRequiredSkills=("ux")
typescriptRequiredSkills=("typescript")
nestRequiredSkills=("nestjs")
expressRequiredSkills=("express")
typeormRequiredSkills=("typeorm")
serverlessRequiredSkills=("serverless")
ecsRequiredSkills=("ecs")
allGateSkills=("${requiredSkills[@]}" "${frontendRequiredSkills[@]}" "${reactRequiredSkills[@]}"
  "${uxRequiredSkills[@]}" "${typescriptRequiredSkills[@]}" "${nestRequiredSkills[@]}" "${expressRequiredSkills[@]}"
  "${typeormRequiredSkills[@]}" "${serverlessRequiredSkills[@]}" "${ecsRequiredSkills[@]}")
loadedSentinel="WF_SKILL_LOADED:"
blockInstructions="Skill gate: this session edited code without loading the required team skills. Run: bash \"$scriptDir/skill-gate.sh\" load — read the printed skills, re-check the edits you made against them (fix violations, add missing test coverage), then finish."

markerPathFor() {
  mkdir -p "$markerDir"
  printf '%s/%s.%s' "$markerDir" "$(printf '%s' "$1" | shasum -a 256 | cut -c1-16)" "$2"
}

sessionKeyFrom() {
  jq -r '.session_id // .cwd // empty' <<<"$1"
}

isCodeFile() {
  case "$1" in
    /tmp/*|/private/tmp/*) return 1 ;;
    *) ;;
  esac
  case "$1" in
    *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.vue|*.svelte|*.py|*.rb|*.go|*.rs|*.java|*.kt|*.swift) return 0 ;;
    *.c|*.cc|*.cpp|*.h|*.hpp|*.cs|*.php|*.sh|*.bash|*.zsh) return 0 ;;
    *) return 1 ;;
  esac
}

isFrontendFile() {
  case "$1" in
    /tmp/*|/private/tmp/*) return 1 ;;
    *) ;;
  esac
  case "$1" in
    *.vue) return 0 ;;
    *) return 1 ;;
  esac
}

isReactFile() {
  case "$1" in
    /tmp/*|/private/tmp/*) return 1 ;;
    *) ;;
  esac
  case "$1" in
    *.tsx|*.jsx) return 0 ;;
    *) return 1 ;;
  esac
}

isUxFile() {
  case "$1" in
    /tmp/*|/private/tmp/*) return 1 ;;
    *) ;;
  esac
  case "$1" in
    *.css|*.html|*.htm|*.vue|*.jsx|*.tsx) return 0 ;;
    *) return 1 ;;
  esac
}

isTypescriptFile() {
  case "$1" in
    /tmp/*|/private/tmp/*) return 1 ;;
    *.ts|*.tsx) return 0 ;;
    *) return 1 ;;
  esac
}

manifestDependencies() {
  local dir manifest
  dir="$(dirname "$1")"
  while [ "$dir" != "/" ] && [ "$dir" != "." ] && [ ! -f "$dir/package.json" ]; do
    dir="$(dirname "$dir")"
  done
  manifest="$dir/package.json"
  [ -f "$manifest" ] || return 0
  jq -r '[.dependencies, .devDependencies, .peerDependencies] | map(select(. != null) | keys[]) | .[]' \
    "$manifest" 2>/dev/null || true
}

hasDependency() {
  grep -qxF "$2" <<<"$1"
}

isNestFile() {
  isTypescriptFile "$1" && hasDependency "$2" "@nestjs/core"
}

isExpressFile() {
  isTypescriptFile "$1" && hasDependency "$2" "express"
}

isNuxtFile() {
  isTypescriptFile "$1" && hasDependency "$2" "nuxt"
}

changedPaths() {
  local dir
  dir="$(dirname "$1")"
  while [ ! -d "$dir" ] && [ "$dir" != "/" ]; do dir="$(dirname "$dir")"; done
  git -C "$dir" status --porcelain --untracked-files=all 2>/dev/null | cut -c4- || true
}

isMixedJsTsChangeFile() {
  case "$1" in
    /tmp/*|/private/tmp/*) return 1 ;;
    *.js|*.ts) ;;
    *) return 1 ;;
  esac
  local changed
  changed="$(changedPaths "$1")"$'\n'"$1"
  grep -qE '\.js($| )' <<<"$changed" && grep -qE '\.ts($| )' <<<"$changed"
}

isTypeormFile() {
  isTypescriptFile "$1" || return 1
  case "$1" in
    *.entity.ts|*/migrations/*.ts|*data-source*.ts) return 0 ;;
    *) hasDependency "$2" "typeorm" ;;
  esac
}

isServerlessFile() {
  case "$1" in
    /tmp/*|/private/tmp/*) return 1 ;;
    *) ;;
  esac
  case "$(basename "$1")" in
    serverless.yml|serverless.yaml|serverless.ts|template.yaml) return 0 ;;
    *) return 1 ;;
  esac
}

isEcsFile() {
  case "$1" in
    /tmp/*|/private/tmp/*) return 1 ;;
    *) ;;
  esac
  case "$(basename "$1")" in
    *.md|*.ts|*.js|*.sh) return 1 ;;
    Dockerfile*|task-definition*.json) return 0 ;;
    *) return 1 ;;
  esac
}

stackSkillsFor() {
  local dependencies=""
  if isTypescriptFile "$1"; then dependencies="$(manifestDependencies "$1")"; fi
  if isFrontendFile "$1" || isNuxtFile "$1" "$dependencies"; then printf '%s\n' "${frontendRequiredSkills[@]}"; fi
  if isReactFile "$1"; then printf '%s\n' "${reactRequiredSkills[@]}"; fi
  if isUxFile "$1"; then printf '%s\n' "${uxRequiredSkills[@]}"; fi
  if isTypescriptFile "$1"; then printf '%s\n' "${typescriptRequiredSkills[@]}"; fi
  if isNestFile "$1" "$dependencies"; then printf '%s\n' "${nestRequiredSkills[@]}"; fi
  if isExpressFile "$1" "$dependencies" || isMixedJsTsChangeFile "$1"; then printf '%s\n' "${expressRequiredSkills[@]}"; fi
  if isTypeormFile "$1" "$dependencies"; then printf '%s\n' "${typeormRequiredSkills[@]}"; fi
  if isServerlessFile "$1"; then printf '%s\n' "${serverlessRequiredSkills[@]}"; fi
  if isEcsFile "$1"; then printf '%s\n' "${ecsRequiredSkills[@]}"; fi
}

case "${1:-}" in
  check)
    [ "${WF_MANAGED_SESSION:-}" = "1" ] && exit 0
    input="$(cat)"
    filePath="$(jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' <<<"$input")"
    [ -n "$filePath" ] || exit 0
    neededSkills=()
    if isCodeFile "$filePath"; then neededSkills+=("${requiredSkills[@]}"); fi
    while IFS= read -r stackSkill; do
      [ -n "$stackSkill" ] && neededSkills+=("$stackSkill")
    done < <(stackSkillsFor "$filePath")
    [ "${#neededSkills[@]}" -gt 0 ] || exit 0
    sessionKey="$(sessionKeyFrom "$input")"
    [ -n "$sessionKey" ] || exit 0
    missingSkills=()
    for skill in "${neededSkills[@]}"; do
      [ -f "$(markerPathFor "$sessionKey" "$skill")" ] || missingSkills+=("$skill")
    done
    [ "${#missingSkills[@]}" -gt 0 ] || exit 0
    reason="Call the Skill tool now. Do not retry the edit until every skill below is loaded."
    for skill in "${missingSkills[@]}"; do
      reason+=$'\n'"Skill tool, skill: \"$skill\""
    done
    reason+=$'\n'"Skill gate: team skills must be loaded before editing code in an interactive session."
    reason+=$'\n'"Each skill is recorded automatically and only needs to be loaded once per session."
    jq -cn --arg reason "$reason" \
      '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$reason}}'
    ;;
  mark)
    input="$(cat)"
    skill="$(jq -r '.tool_input.skill // empty' <<<"$input")"
    sessionKey="$(sessionKeyFrom "$input")"
    case " ${allGateSkills[*]} " in
      *" $skill "*)
        [ -n "$sessionKey" ] || exit 0
        date +%Y-%m-%dT%H:%M:%S%z > "$(markerPathFor "$sessionKey" "$skill")"
        find "$markerDir" -type f -mtime +7 -delete 2>/dev/null || true
        ;;
      *) ;;
    esac
    ;;
  check-stop)
    [ "${WF_MANAGED_SESSION:-}" = "1" ] && exit 0
    input="$(cat)"
    transcript="$(jq -r '.transcript_path // empty' <<<"$input")"
    { [ -n "$transcript" ] && [ -f "$transcript" ]; } || exit 0
    grep -qF 'apply_patch' "$transcript" || exit 0
    editEvidence="$(jq -r 'select(.type == "response_item"
        and (.payload.type? == "function_call" or .payload.type? == "custom_tool_call")
        and .payload.name? == "apply_patch") | "yes"' "$transcript" 2>/dev/null | head -n 1 || true)"
    [ "$editEvidence" = "yes" ] || exit 0
    allLoaded=1
    for skill in "${requiredSkills[@]}"; do
      grep -qF "$loadedSentinel $skill" "$transcript" || allLoaded=0
    done
    if [ "$allLoaded" = "1" ]; then
      patchBodies="$(jq -r 'select(.type == "response_item"
          and (.payload.type? == "function_call" or .payload.type? == "custom_tool_call")
          and .payload.name? == "apply_patch") | (.payload.input? // ([.payload.arguments? | fromjson? | .. | strings] | join("\n"))) // empty' "$transcript" 2>/dev/null || true)"
      stackSkillMissing=0
      patchCwd="$(jq -r '.cwd // empty' <<<"$input")"
      while IFS= read -r patchedPath; do
        [ -n "$patchedPath" ] || continue
        case "$patchedPath" in
          /*) ;;
          *) patchedPath="${patchCwd:-.}/$patchedPath" ;;
        esac
        while IFS= read -r stackSkill; do
          [ -n "$stackSkill" ] || continue
          grep -qF "$loadedSentinel $stackSkill" "$transcript" || stackSkillMissing=1
        done < <(stackSkillsFor "$patchedPath")
      done < <(sed -nE 's/^\*\*\* (Add|Update|Delete) File: (.*)$/\2/p' <<<"$patchBodies")
      [ "$stackSkillMissing" = "0" ] && exit 0
    fi
    jq -cn --arg reason "$blockInstructions" '{decision:"block",reason:$reason}'
    ;;
  load)
    for skill in "${allGateSkills[@]}"; do
      cat "$skillContentDir/$skill/SKILL.md"
      echo "$loadedSentinel $skill"
    done
    ;;
  *)
    echo "usage: skill-gate.sh {check|mark|check-stop|load}" >&2
    exit 64
    ;;
esac
