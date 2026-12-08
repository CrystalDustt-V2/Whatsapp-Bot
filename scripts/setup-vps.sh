#!/usr/bin/env bash
# Idempotent VPS system prerequisite & bootstrap installer for CrystalDust WhatsApp Bot.
# Supports Ubuntu/Debian (apt), RHEL/Rocky/Alma/Fedora (dnf/yum), Alpine (apk), and Arch (pacman).

set -Eeuo pipefail

export DEBIAN_FRONTEND="${DEBIAN_FRONTEND:-noninteractive}"
export NEEDRESTART_MODE="${NEEDRESTART_MODE:-a}"

NODE_MAJOR="${NODE_MAJOR:-22}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd || pwd)"
BOT_USER="${SUDO_USER:-$(id -un 2>/dev/null || echo root)}"
BOT_PORT="${PORT:-3001}"

WITH_SWAP="auto"
WITH_REDIS=1
WITH_PM2=1
WITH_POSTGRES=0
WITH_DOCKER=0
WITH_CADDY=0
WITH_SYSTEMD=0
WITH_FIREWALL=0
SKIP_PROJECT=0
FORCE_YTDLP=0
FORCE_NODE=0
DRY_RUN=0

SUDO=""
OS_ID="unknown"
OS_LIKE=""
OS_NAME="Unknown Linux"
PKG_MGR="unknown"
ARCH="$(uname -m 2>/dev/null || echo x86_64)"
APT_UPDATED=0

log() {
  if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
    printf '\033[1;32m[setup-vps]\033[0m %s\n' "$*"
  else
    printf '[setup-vps] %s\n' "$*"
  fi
}

warn() {
  if [[ -t 2 && -z "${NO_COLOR:-}" ]]; then
    printf '\033[1;33m[warn]\033[0m %s\n' "$*" >&2
  else
    printf '[warn] %s\n' "$*" >&2
  fi
}

die() {
  if [[ -t 2 && -z "${NO_COLOR:-}" ]]; then
    printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2
  else
    printf '[error] %s\n' "$*" >&2
  fi
  exit 1
}

on_err() {
  local line="${1:-?}"
  local cmd="${2:-?}"
  die "Failed at line ${line}: ${cmd}"
}
trap 'on_err "$LINENO" "$BASH_COMMAND"' ERR

usage() {
  cat <<'EOF'
Usage: bash scripts/setup-vps.sh [options]

Installs and verifies all system prerequisites for running the WhatsApp Hybrid Bot on a VPS:
  - Base tools & native build toolchain (git, curl, python3, tar, xz, unzip, openssl, gcc/g++/make)
  - Node.js 22 LTS + npm (unless Node >= 20 LTS is already installed)
  - ffmpeg + ffprobe (with libwebp/libopus codec check + static binary fallback)
  - Latest official yt-dlp (GitHub release binary/zipapp, never stale distro packages)
  - Redis server (for OutboundQueue dashboard sending, localhost:6379)
  - PM2 global process manager (unless --skip-pm2)
  - Project bootstrap (npm ci --include=dev, prisma generate, npm run build, runtime dirs, npm run doctor)

Options:
  --node-major <ver>   Node.js LTS major version to install if missing/old (default: 22)
  --repo-dir <path>    Repository root directory (default: parent of this script)
  --user <username>    Owner user for systemd service & runtime files (default: SUDO_USER or current)
  --port <port>        API/dashboard port for UFW firewall rule (default: 3001)
  --with-postgres      Install and start local PostgreSQL server
  --with-docker        Install Docker Engine + docker compose plugin
  --with-caddy         Install Caddy reverse proxy (for automatic HTTPS domains)
  --with-systemd       Create & enable /etc/systemd/system/whatsapp-bot.service
  --with-firewall      Configure UFW firewall (allows OpenSSH, bot port, and 80/443 if Caddy enabled)
  --with-swap          Create a 2G /swapfile if swap is currently absent
  --no-swap            Skip automatic low-RAM swapfile creation
  --skip-redis         Do not install/start local Redis server
  --skip-pm2           Do not install PM2 globally
  --skip-project       Only install OS prerequisites; skip npm ci / prisma / build / doctor
  --force-node         Install/reinstall Node.js NODE_MAJOR even if Node >= 20 exists
  --force-ytdlp        Re-download latest yt-dlp even if already installed
  --dry-run            Print detected system info and planned actions without modifying the VPS
  -h, --help           Show this help message
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --node-major)
        [[ $# -ge 2 ]] || die "--node-major requires a value"
        NODE_MAJOR="$2"
        shift 2
        ;;
      --repo-dir)
        [[ $# -ge 2 ]] || die "--repo-dir requires a value"
        REPO_DIR="$2"
        shift 2
        ;;
      --user)
        [[ $# -ge 2 ]] || die "--user requires a value"
        BOT_USER="$2"
        shift 2
        ;;
      --port)
        [[ $# -ge 2 ]] || die "--port requires a value"
        BOT_PORT="$2"
        shift 2
        ;;
      --with-postgres) WITH_POSTGRES=1; shift ;;
      --with-docker) WITH_DOCKER=1; shift ;;
      --with-caddy) WITH_CADDY=1; shift ;;
      --with-systemd) WITH_SYSTEMD=1; shift ;;
      --with-firewall) WITH_FIREWALL=1; shift ;;
      --with-swap) WITH_SWAP="yes"; shift ;;
      --no-swap) WITH_SWAP="no"; shift ;;
      --skip-redis) WITH_REDIS=0; shift ;;
      --skip-pm2) WITH_PM2=0; shift ;;
      --skip-project) SKIP_PROJECT=1; shift ;;
      --force-node) FORCE_NODE=1; shift ;;
      --force-ytdlp) FORCE_YTDLP=1; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option: $1 (use --help for usage)"
        ;;
    esac
  done
}

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] %s\n' "$*"
    return 0
  fi
  "$@"
}

run_root() {
  if [[ -n "$SUDO" ]]; then
    run_cmd "$SUDO" "$@"
  else
    run_cmd "$@"
  fi
}

retry_cmd() {
  local attempts=3
  local delay=3
  local i
  for ((i = 1; i <= attempts; i++)); do
    if "$@"; then
      return 0
    fi
    if [[ "$i" -lt "$attempts" ]]; then
      warn "Command failed (attempt ${i}/${attempts}), retrying in ${delay}s: $*"
      sleep "$delay"
      delay=$((delay * 2))
    fi
  done
  return 1
}

run_as_bot_user() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run (%s)] %s\n' "$BOT_USER" "$*"
    return 0
  fi
  if [[ "$(id -u)" -eq 0 && "$BOT_USER" != "root" ]] && id "$BOT_USER" >/dev/null 2>&1; then
    if command -v sudo >/dev/null 2>&1; then
      sudo -H -u "$BOT_USER" "$@"
    elif command -v su >/dev/null 2>&1; then
      local quoted=""
      local arg
      for arg in "$@"; do
        quoted+=" $(printf '%q' "$arg")"
      done
      su -s /bin/bash "$BOT_USER" -c "${quoted# }"
    else
      "$@"
    fi
  else
    "$@"
  fi
}

setup_privilege() {
  if [[ "$(id -u 2>/dev/null || echo 1)" -eq 0 ]]; then
    SUDO=""
    return 0
  fi
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      sudo -v || die "Root or sudo privileges are required to install system packages."
    fi
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    SUDO="sudo"
    warn "Not root and sudo missing; continuing only because --dry-run is active."
    return 0
  fi
  die "Please run this script as root or with sudo installed."
}

detect_platform() {
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    source /etc/os-release
    OS_ID="${ID:-unknown}"
    OS_LIKE="${ID_LIKE:-}"
    OS_NAME="${PRETTY_NAME:-${ID:-Linux}}"
  elif [[ "$DRY_RUN" -eq 1 ]]; then
    OS_ID="dry-run"
    OS_NAME="$(uname -s 2>/dev/null || echo Unknown)"
  else
    die "Unsupported OS: /etc/os-release not found (run on a Linux VPS)."
  fi

  if command -v apt-get >/dev/null 2>&1; then
    PKG_MGR="apt"
  elif command -v dnf >/dev/null 2>&1; then
    PKG_MGR="dnf"
  elif command -v yum >/dev/null 2>&1; then
    PKG_MGR="yum"
  elif command -v apk >/dev/null 2>&1; then
    PKG_MGR="apk"
  elif command -v pacman >/dev/null 2>&1; then
    PKG_MGR="pacman"
  elif [[ "$DRY_RUN" -eq 1 ]]; then
    PKG_MGR="apt"
  else
    die "No supported package manager found (apt, dnf, yum, apk, pacman)."
  fi

  log "Detected OS: ${OS_NAME} (${OS_ID}) | Arch: ${ARCH} | Package Manager: ${PKG_MGR}"
}

pkg_update() {
  case "$PKG_MGR" in
    apt)
      if [[ "$APT_UPDATED" -eq 0 ]]; then
        retry_cmd run_root env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 update -y
        APT_UPDATED=1
      fi
      ;;
    dnf)
      retry_cmd run_root dnf makecache -y
      ;;
    yum)
      retry_cmd run_root yum makecache -y
      ;;
    apk)
      retry_cmd run_root apk update
      ;;
    pacman)
      retry_cmd run_root pacman -Sy --noconfirm
      ;;
  esac
}

pkg_install() {
  case "$PKG_MGR" in
    apt)
      pkg_update
      retry_cmd run_root env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a \
        apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends "$@"
      ;;
    dnf)
      retry_cmd run_root dnf install -y "$@"
      ;;
    yum)
      retry_cmd run_root yum install -y "$@"
      ;;
    apk)
      retry_cmd run_root apk add --no-cache "$@"
      ;;
    pacman)
      retry_cmd run_root pacman -S --noconfirm --needed "$@"
      ;;
  esac
}

service_enable_start() {
  local svc="$1"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] enable & start service: %s\n' "$svc"
    return 0
  fi
  if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
    run_root systemctl enable --now "$svc" || {
      warn "Could not systemctl enable --now ${svc}; attempting direct start"
      run_root systemctl start "$svc" || true
    }
  elif command -v rc-service >/dev/null 2>&1; then
    run_root rc-update add "$svc" default || true
    run_root rc-service "$svc" start || true
  elif command -v service >/dev/null 2>&1; then
    run_root service "$svc" start || true
  else
    warn "No init system detected to auto-start service '${svc}'; start it manually if needed."
  fi
}

ensure_swap() {
  if [[ "$WITH_SWAP" == "no" ]]; then
    return 0
  fi

  local has_swap=0
  if [[ -r /proc/swaps ]] && awk 'NR>1 {found=1} END {exit !found}' /proc/swaps 2>/dev/null; then
    has_swap=1
  fi
  if [[ "$has_swap" -eq 1 ]]; then
    return 0
  fi

  local mem_mb=2048
  if [[ -r /proc/meminfo ]]; then
    mem_mb="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"
  fi

  if [[ "$WITH_SWAP" == "auto" && "$mem_mb" -ge 1536 ]]; then
    return 0
  fi

  if [[ -f /swapfile ]]; then
    log "Enabling existing /swapfile..."
    run_root chmod 600 /swapfile
    run_root swapon /swapfile || warn "Swap not permitted in this container/VPS kernel; continuing without swap."
    return 0
  fi

  log "Low RAM detected (${mem_mb} MiB) or --with-swap requested: creating 2G /swapfile..."
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] create 2G /swapfile & swapon /swapfile\n'
    return 0
  fi

  if command -v fallocate >/dev/null 2>&1 && run_root fallocate -l 2G /swapfile; then
    :
  else
    run_root dd if=/dev/zero of=/swapfile bs=1M count=2048 status=progress
  fi
  run_root chmod 600 /swapfile
  run_root mkswap /swapfile
  if run_root swapon /swapfile; then
    if ! grep -q '^/swapfile ' /etc/fstab 2>/dev/null; then
      printf '/swapfile none swap sw 0 0\n' | run_root tee -a /etc/fstab >/dev/null
    fi
    log "2G swapfile active."
  else
    warn "swapon failed (common on OpenVZ/LXC VPS). Removing unused /swapfile and continuing."
    run_root rm -f /swapfile
  fi
}

install_base_tools() {
  log "Installing base tools & native build toolchain..."
  case "$PKG_MGR" in
    apt)
      pkg_install git curl wget ca-certificates gnupg lsb-release tar xz-utils unzip python3 python3-venv openssl build-essential
      ;;
    dnf|yum)
      local pkgs=(git wget ca-certificates tar xz unzip python3 openssl gcc gcc-c++ make)
      # Avoid curl vs curl-minimal conflict on EL9/Fedora.
      if ! command -v curl >/dev/null 2>&1; then
        pkgs+=(curl)
      fi
      pkg_install "${pkgs[@]}"
      ;;
    apk)
      pkg_install git curl ca-certificates tar xz unzip python3 openssl build-base bash
      ;;
    pacman)
      pkg_install git curl ca-certificates tar xz unzip python openssl base-devel
      ;;
  esac
}

node_version_ok() {
  command -v node >/dev/null 2>&1 || return 1
  command -v npm >/dev/null 2>&1 || return 1
  local raw
  raw="$(node -v 2>/dev/null || echo '')"
  raw="${raw#v}"
  local major="${raw%%.*}"
  local rest="${raw#*.}"
  local minor="${rest%%.*}"
  [[ "$major" =~ ^[0-9]+$ ]] || return 1
  [[ "$minor" =~ ^[0-9]+$ ]] || minor=0
  if [[ "$major" -gt 20 ]]; then
    return 0
  fi
  if [[ "$major" -eq 20 && "$minor" -ge 19 ]]; then
    return 0
  fi
  return 1
}

install_nodejs() {
  if [[ "$FORCE_NODE" -eq 0 ]] && node_version_ok; then
    log "Node.js already installed: $(node -v) (npm $(npm -v))"
    return 0
  fi

  log "Installing Node.js ${NODE_MAJOR}.x LTS..."
  case "$PKG_MGR" in
    apt)
      pkg_update
      run_root mkdir -p /etc/apt/keyrings
      if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '[dry-run] install NodeSource GPG key + node_%s.x apt repo\n' "$NODE_MAJOR"
      else
        curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
          | run_root gpg --yes --dearmor -o /etc/apt/keyrings/nodesource.gpg
        printf 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_%s.x nodistro main\n' "$NODE_MAJOR" \
          | run_root tee /etc/apt/sources.list.d/nodesource.list >/dev/null
      fi
      APT_UPDATED=0
      pkg_install nodejs
      ;;
    dnf|yum)
      if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '[dry-run] configure NodeSource %s.x RPM repo & install nodejs\n' "$NODE_MAJOR"
      else
        curl -fsSL "https://rpm.nodesource.com/setup_${NODE_MAJOR}.x" | run_root bash -
      fi
      pkg_install nodejs
      ;;
    apk)
      pkg_install nodejs npm
      ;;
    pacman)
      pkg_install nodejs npm
      ;;
  esac

  if [[ "$DRY_RUN" -eq 0 ]]; then
    node_version_ok || die "Node.js >= 20.19 installation verification failed."
    log "Installed Node.js $(node -v), npm $(npm -v)"
  fi
}

ffmpeg_has_required_codecs() {
  command -v ffmpeg >/dev/null 2>&1 || return 1
  command -v ffprobe >/dev/null 2>&1 || return 1
  local encoders
  encoders="$(ffmpeg -hide_banner -encoders 2>/dev/null || true)"
  [[ "$encoders" == *libwebp* && "$encoders" == *libopus* ]]
}

first_line() {
  local out
  out="$("$@" 2>/dev/null || true)"
  out="${out%%$'\n'*}"
  printf '%s' "${out%%$'\r'*}"
}

install_ffmpeg() {
  log "Installing ffmpeg & ffprobe..."
  if [[ "$PKG_MGR" == "dnf" || "$PKG_MGR" == "yum" ]]; then
    # RHEL/Rocky/Alma often lack ffmpeg in base repos unless EPEL + RPM Fusion are enabled; static fallback handles that automatically.
    pkg_install ffmpeg || warn "Distro ffmpeg package unavailable in base repo; will use static media binary fallback if needed."
  else
    pkg_install ffmpeg
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    return 0
  fi

  if ffmpeg_has_required_codecs; then
    log "ffmpeg & ffprobe ready (libwebp + libopus verified): $(first_line ffmpeg -version)"
  else
    warn "System ffmpeg/ffprobe missing or lacks libwebp/libopus; installing static ffmpeg/ffprobe via scripts/media-binaries.js..."
    if [[ -f "${REPO_DIR}/scripts/media-binaries.js" ]] && command -v node >/dev/null 2>&1; then
      run_as_bot_user node "${REPO_DIR}/scripts/media-binaries.js" --force-ffmpeg
    else
      warn "scripts/media-binaries.js not present yet; run 'npm run binaries:install' once repo is cloned."
    fi
  fi
}

is_musl_libc() {
  [[ "$OS_ID" == "alpine" ]] && return 0
  case "$(ldd --version 2>&1 || true)" in
    *musl*|*MUSL*) return 0 ;;
    *) return 1 ;;
  esac
}

install_ytdlp() {
  if [[ "$FORCE_YTDLP" -eq 0 && -x /usr/local/bin/yt-dlp ]]; then
    local ver
    ver="$(/usr/local/bin/yt-dlp --version 2>/dev/null || true)"
    if [[ -n "$ver" ]]; then
      log "Latest yt-dlp binary already installed at /usr/local/bin/yt-dlp (${ver}). Use --force-ytdlp to update."
      return 0
    fi
  fi

  local asset="yt-dlp_linux"
  if is_musl_libc; then
    # Universal Python zipapp works cleanly on Alpine/musl with system python3.
    asset="yt-dlp"
  else
    case "$ARCH" in
      x86_64|amd64) asset="yt-dlp_linux" ;;
      aarch64|arm64) asset="yt-dlp_linux_aarch64" ;;
      *) asset="yt-dlp" ;;
    esac
  fi

  local url="https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}"
  local target="/usr/local/bin/yt-dlp"
  log "Installing latest yt-dlp (${asset}) to ${target}..."

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] download %s -> %s (chmod 0755)\n' "$url" "$target"
    return 0
  fi

  local tmp
  tmp="$(mktemp)"
  retry_cmd curl -fsSL --connect-timeout 15 --max-time 120 "$url" -o "$tmp"
  chmod 0755 "$tmp"
  "$tmp" --version >/dev/null || {
    rm -f "$tmp"
    die "Downloaded yt-dlp binary (${asset}) failed execution check."
  }
  run_root install -m 0755 "$tmp" "$target"
  rm -f "$tmp"
  hash -r || true

  local resolved
  resolved="$(command -v yt-dlp || true)"
  if [[ "$resolved" != "$target" ]]; then
    warn "PATH resolves yt-dlp to '${resolved}' instead of '${target}'. Set YT_DLP_PATH=${target} in .env if needed."
  fi
  log "yt-dlp ready: $("$target" --version)"
}

install_redis() {
  if [[ "$WITH_REDIS" -eq 0 ]]; then
    log "Skipping Redis (--skip-redis)."
    return 0
  fi

  log "Installing and enabling Redis server..."
  case "$PKG_MGR" in
    apt)
      pkg_install redis-server
      service_enable_start redis-server
      ;;
    dnf|yum)
      pkg_install redis || pkg_install valkey || true
      if command -v redis-server >/dev/null 2>&1; then
        service_enable_start redis
      elif command -v valkey-server >/dev/null 2>&1; then
        service_enable_start valkey
      fi
      ;;
    apk|pacman)
      pkg_install redis
      service_enable_start redis
      ;;
  esac

  if [[ "$DRY_RUN" -eq 0 ]] && command -v redis-cli >/dev/null 2>&1; then
    if ! redis-cli ping >/dev/null 2>&1 && command -v redis-server >/dev/null 2>&1; then
      log "No active init service for Redis; starting redis-server in background daemon mode..."
      run_root redis-server --daemonize yes --bind 127.0.0.1 || true
      sleep 1
    fi
    if redis-cli ping >/dev/null 2>&1; then
      log "Redis responding on localhost:6379 (PONG)."
    else
      warn "Redis installed, but redis-cli ping failed (start manually with: redis-server --daemonize yes)."
    fi
  fi
}

install_postgres() {
  if [[ "$WITH_POSTGRES" -eq 0 ]]; then
    return 0
  fi
  log "Installing and starting PostgreSQL..."
  case "$PKG_MGR" in
    apt)
      pkg_install postgresql postgresql-contrib
      service_enable_start postgresql
      ;;
    dnf|yum)
      pkg_install postgresql-server
      if [[ "$DRY_RUN" -eq 0 && ! -s /var/lib/pgsql/data/PG_VERSION ]]; then
        run_root postgresql-setup --initdb || true
      fi
      service_enable_start postgresql
      ;;
    apk)
      pkg_install postgresql postgresql-contrib
      service_enable_start postgresql
      ;;
    pacman)
      pkg_install postgresql
      service_enable_start postgresql
      ;;
  esac
}

install_pm2() {
  if [[ "$WITH_PM2" -eq 0 ]]; then
    return 0
  fi
  if command -v pm2 >/dev/null 2>&1; then
    log "PM2 already installed: $(pm2 -v 2>/dev/null || echo ok)"
    return 0
  fi
  log "Installing PM2 process manager globally..."
  local global_prefix
  global_prefix="$(npm prefix -g 2>/dev/null || echo '/usr/local')"
  if [[ -w "$global_prefix" || -w "${global_prefix}/lib" ]]; then
    retry_cmd run_cmd npm install -g pm2
  else
    retry_cmd run_root env "PATH=${PATH}" npm install -g pm2
  fi
}

install_docker() {
  if [[ "$WITH_DOCKER" -eq 0 ]]; then
    return 0
  fi
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    log "Docker & Compose plugin already installed: $(docker --version)"
    return 0
  fi

  log "Installing Docker Engine + Compose plugin..."
  case "$PKG_MGR" in
    apt|dnf|yum)
      if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '[dry-run] install Docker Engine via https://get.docker.com\n'
      else
        curl -fsSL https://get.docker.com | run_root sh
      fi
      service_enable_start docker
      if [[ "$BOT_USER" != "root" ]] && id "$BOT_USER" >/dev/null 2>&1; then
        run_root usermod -aG docker "$BOT_USER" || true
      fi
      ;;
    apk)
      pkg_install docker docker-cli-compose
      service_enable_start docker
      ;;
    pacman)
      pkg_install docker docker-compose
      service_enable_start docker
      ;;
  esac
}

install_caddy() {
  if [[ "$WITH_CADDY" -eq 0 ]]; then
    return 0
  fi
  if command -v caddy >/dev/null 2>&1; then
    log "Caddy already installed: $(caddy version 2>/dev/null || echo ok)"
    return 0
  fi
  log "Installing Caddy reverse proxy (for automatic HTTPS)..."
  case "$PKG_MGR" in
    apt)
      pkg_install debian-keyring debian-archive-keyring apt-transport-https
      if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '[dry-run] add Caddy official apt repo & install caddy\n'
      else
        curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
          | run_root gpg --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
        curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
          | run_root tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
      fi
      APT_UPDATED=0
      pkg_install caddy
      service_enable_start caddy
      ;;
    dnf|yum)
      if [[ "$DRY_RUN" -eq 0 ]]; then
        run_root dnf install -y 'dnf-command(copr)' || true
        run_root dnf copr enable -y @caddy/caddy || true
      fi
      pkg_install caddy
      service_enable_start caddy
      ;;
    apk|pacman)
      pkg_install caddy
      service_enable_start caddy
      ;;
  esac
}

setup_firewall() {
  if [[ "$WITH_FIREWALL" -eq 0 ]]; then
    return 0
  fi
  log "Configuring UFW firewall (OpenSSH + port ${BOT_PORT})..."
  if [[ "$PKG_MGR" == "apt" || "$PKG_MGR" == "pacman" ]]; then
    command -v ufw >/dev/null 2>&1 || pkg_install ufw
  fi
  if [[ "$DRY_RUN" -eq 0 ]] && ! command -v ufw >/dev/null 2>&1; then
    warn "ufw not available on this distro; configure firewall rules manually."
    return 0
  fi
  # Always allow SSH before enabling UFW so the session never locks out.
  run_root ufw allow OpenSSH
  run_root ufw allow "${BOT_PORT}/tcp"
  if [[ "$WITH_CADDY" -eq 1 ]]; then
    run_root ufw allow 80/tcp
    run_root ufw allow 443/tcp
  fi
  run_root ufw --force enable
}

install_systemd_service() {
  if [[ "$WITH_SYSTEMD" -eq 0 ]]; then
    return 0
  fi
  if [[ ! -d /run/systemd/system && "$DRY_RUN" -eq 0 ]]; then
    warn "systemd is not active in this environment; skipping service file creation."
    return 0
  fi

  local node_bin
  node_bin="$(command -v node || echo '/usr/bin/node')"
  local unit_path="/etc/systemd/system/whatsapp-bot.service"
  log "Installing systemd unit ${unit_path} (User=${BOT_USER}, WorkingDirectory=${REPO_DIR})..."

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] write %s & systemctl enable whatsapp-bot\n' "$unit_path"
    return 0
  fi

  cat <<EOF | run_root tee "$unit_path" >/dev/null
[Unit]
Description=CrystalDust WhatsApp Hybrid Bot
After=network-online.target redis-server.service postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=${BOT_USER}
WorkingDirectory=${REPO_DIR}
Environment=NODE_ENV=production
ExecStart=${node_bin} ${REPO_DIR}/dist/index.js
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

  run_root systemctl daemon-reload
  run_root systemctl enable whatsapp-bot.service
  log "Systemd unit enabled (start after configuring .env: sudo systemctl start whatsapp-bot)"
}

bootstrap_project() {
  if [[ "$SKIP_PROJECT" -eq 1 ]]; then
    log "Skipping project build/bootstrap (--skip-project)."
    return 0
  fi
  if [[ ! -f "${REPO_DIR}/package.json" ]]; then
    warn "No package.json found in '${REPO_DIR}'; skipping npm ci / prisma / build."
    return 0
  fi

  log "Bootstrapping bot repository in ${REPO_DIR}..."
  if [[ -d "${REPO_DIR}/.git" ]]; then
    run_as_bot_user git -C "$REPO_DIR" config core.fileMode false || true
  fi

  run_as_bot_user mkdir -p "${REPO_DIR}/sessions" "${REPO_DIR}/logs" "${REPO_DIR}/temp" "${REPO_DIR}/deleted-media"

  if [[ ! -f "${REPO_DIR}/.env" && -f "${REPO_DIR}/.env.example" ]]; then
    log "Creating initial .env from .env.example (edit with your credentials before starting)."
    run_as_bot_user cp "${REPO_DIR}/.env.example" "${REPO_DIR}/.env"
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] cd %s && npm ci --include=dev && npx prisma generate && npm run build && npm run doctor\n' "$REPO_DIR"
    return 0
  fi

  pushd "$REPO_DIR" >/dev/null
  if [[ -f package-lock.json ]]; then
    retry_cmd run_as_bot_user npm ci --include=dev
  else
    retry_cmd run_as_bot_user npm install --include=dev
  fi

  if [[ -f prisma/schema.prisma ]]; then
    run_as_bot_user npx prisma generate
  fi

  run_as_bot_user npm run build

  if [[ -f scripts/media-binaries.js ]]; then
    run_as_bot_user node scripts/media-binaries.js
  fi

  if [[ -f scripts/doctor.js ]]; then
    log "Running npm run doctor..."
    run_as_bot_user npm run doctor || warn "Doctor reported items needing attention (check .env configuration above)."
  fi
  popd >/dev/null
}

print_summary() {
  local ffmpeg_summary="pending/local"
  if command -v ffmpeg >/dev/null 2>&1; then
    ffmpeg_summary="$(first_line ffmpeg -version)"
    [[ -n "$ffmpeg_summary" ]] || ffmpeg_summary="installed"
  fi

  local redis_summary="skipped"
  if [[ "$WITH_REDIS" -eq 1 ]]; then
    if command -v redis-cli >/dev/null 2>&1; then
      redis_summary="$(redis-cli ping 2>/dev/null || echo 'installed')"
    elif [[ "$DRY_RUN" -eq 1 ]]; then
      redis_summary="pending (dry-run)"
    else
      redis_summary="installed"
    fi
  fi

  cat <<EOF

====================================================================
 VPS Prerequisites Ready!
--------------------------------------------------------------------
 Repo directory : ${REPO_DIR}
 Node.js        : $(command -v node >/dev/null 2>&1 && node -v || echo "pending (dry-run)")
 ffmpeg         : ${ffmpeg_summary}
 yt-dlp         : $(command -v yt-dlp >/dev/null 2>&1 && yt-dlp --version || echo "pending")
 Redis          : ${redis_summary}

 Next Steps:
  1. Edit .env in ${REPO_DIR} (WhatsApp/Dashboard/DB/Google Drive creds)
  2. Re-verify environment:  cd ${REPO_DIR} && npm run doctor
  3. Start bot cleanly:
     - PM2:      pm2 start dist/index.js --name whatsapp-bot && pm2 save
     - Systemd:  sudo systemctl start whatsapp-bot  (if --with-systemd)
     - Docker:   docker compose up -d --build        (if --with-docker)
====================================================================
EOF
}

main() {
  parse_args "$@"
  setup_privilege
  detect_platform
  ensure_swap
  install_base_tools
  install_nodejs
  install_ffmpeg
  install_ytdlp
  install_redis
  install_postgres
  install_pm2
  install_docker
  install_caddy
  setup_firewall
  bootstrap_project
  install_systemd_service
  print_summary
}

main "$@"
