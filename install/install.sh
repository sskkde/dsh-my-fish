#!/usr/bin/env bash
set -euo pipefail

RELEASE_ROOT="https://github.com/sskkde/dsh-my-fish/releases/download"
VERSION="v0.1.0"
PROFILE="web"
MINIMAL=0
DRY_RUN=0

usage() {
  cat <<'USAGE'
Usage: install.sh [options]

Options:
  --version <tag>   Release tag to install (default: v0.1.0)
  --profile <name>  DSH profile to install into (default: web)
  --minimal         Skip installing the memory plugin archive
  --dry-run         Print the plan without downloading or installing
  --help            Show this help
USAGE
}

fail() {
  printf 'install.sh: error: %s\n' "$*" >&2
  exit 1
}

while (($#)); do
  case "$1" in
    --version)
      (($# >= 2)) || fail "--version requires a release tag"
      VERSION="$2"
      shift 2
      ;;
    --profile)
      (($# >= 2)) || fail "--profile requires a profile name"
      PROFILE="$2"
      shift 2
      ;;
    --minimal)
      MINIMAL=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      fail "unknown option: $1 (use --help for usage)"
      ;;
  esac
done

[[ "$VERSION" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "invalid release tag: use letters, digits, dot, underscore, or hyphen"
[[ "$PROFILE" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "invalid profile name: use letters, digits, dot, underscore, or hyphen"

release_url="$RELEASE_ROOT/$VERSION"
if ((DRY_RUN)); then
  pkg_dir="${DSH_HOME:-$HOME/.dsh}/packages/dsh-my-fish/$VERSION"
  printf 'Dry run: no network requests or installation commands will run.\n'
  printf 'Release: %s\n' "$release_url"
  printf 'Profile: %s\n' "$PROFILE"
  printf 'Archive cache: %s\n' "$pkg_dir"
  printf 'Plan: read SHA256SUMS, discover the 4 .tgz assets, download the selected archives, verify them with sha256sum -c SHA256SUMS, persist them under %s, and install them together.\n' "$pkg_dir"
  if ((MINIMAL)); then
    printf 'Minimal: install 3 core plugin archives and omit the memory plugin archive.\n'
  else
    printf 'Install all 4 plugin archives, including the optional memory plugin.\n'
  fi
  printf 'Install verified archives with: dsh plugin --profile %s add <persisted-archives...>\n' "$PROFILE"
  exit 0
fi

for required_command in curl sha256sum mktemp dsh; do
  command -v "$required_command" >/dev/null 2>&1 || fail "required command not found: $required_command"
done

tmp_dir=""
cleanup() {
  local tmp_basename="${tmp_dir##*/}"
  if [[ -n "$tmp_dir" && "$tmp_dir" == /* && "$tmp_basename" == tmp.* && -d "$tmp_dir" ]] && (( ${#tmp_basename} > 4 )); then
    rm -rf -- "$tmp_dir"
  fi
}
tmp_dir="$(mktemp -d)" || fail "could not create a temporary directory"
trap cleanup EXIT
[[ "$tmp_dir" == /* && "${tmp_dir##*/}" == tmp.* ]] || fail "mktemp returned an unexpected temporary directory"

source_sums="$tmp_dir/SHA256SUMS.download"
manifest="$tmp_dir/SHA256SUMS"
curl --fail --silent --show-error --location "$release_url/SHA256SUMS" --output "$source_sums" \
  || fail "could not download $release_url/SHA256SUMS"

all_assets=()
selected_assets=()
selected_lines=()
memory_count=0
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ -n "$line" ]] || continue
  if [[ "$line" =~ ^([[:xdigit:]]{64})[[:space:]][[:space:]](.+)$ ]]; then
    filename="${BASH_REMATCH[2]}"
    [[ "$filename" == \** ]] && filename="${filename#\*}"
    [[ "$filename" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*\.tgz$ ]] || continue
    all_assets+=("$filename")
    if [[ "${filename,,}" == *memory* ]]; then
      ((memory_count += 1))
      if ((MINIMAL)); then
        continue
      fi
    fi
    selected_assets+=("$filename")
    selected_lines+=("$line")
  fi
done < "$source_sums"

((${#all_assets[@]} == 4)) || fail "expected exactly four .tgz entries in SHA256SUMS; found ${#all_assets[@]}"
((memory_count == 1)) || fail "expected exactly one memory plugin archive in SHA256SUMS; found $memory_count"
((${#selected_assets[@]} > 0)) || fail "no plugin archives selected"
printf '%s\n' "${selected_lines[@]}" > "$manifest"

for archive in "${selected_assets[@]}"; do
  curl --fail --silent --show-error --location "$release_url/$archive" --output "$tmp_dir/$archive" \
    || fail "could not download release archive: $archive"
done

if ! (cd -- "$tmp_dir" && sha256sum -c SHA256SUMS); then
  fail "SHA256 verification failed; no plugins were installed"
fi

pkg_dir="${DSH_HOME:-$HOME/.dsh}/packages/dsh-my-fish/$VERSION"
mkdir -p -- "$pkg_dir" || fail "could not create persistent package directory: $pkg_dir"
installed_paths=()
for archive in "${selected_assets[@]}"; do
  cp -f -- "$tmp_dir/$archive" "$pkg_dir/$archive" || fail "could not persist verified archive: $archive"
  installed_paths+=("$pkg_dir/$archive")
done
cp -f -- "$manifest" "$pkg_dir/SHA256SUMS" || fail "could not persist SHA256SUMS"

if ! dsh plugin --profile "$PROFILE" add "${installed_paths[@]}"; then
  fail "DSH could not install archives from $pkg_dir"
fi

printf 'Installation complete for profile %s from %s (archives stored in %s).\n' "$PROFILE" "$VERSION" "$pkg_dir"
