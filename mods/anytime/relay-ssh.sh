#!/bin/sh
# Anytime — Safe two-hop SSH transport adapter for `hc machine add --via`.
#
# Invocation contract from herdr-core (platform/unix.rs):
#   sh -c '<via text> "$1"' sh <remote-line>
# Registered as:
#   --via "'<appHome>/mods/anytime/relay-ssh.sh' '<jumpTarget>' '<destTarget>'"
# So this script receives:
#   $1 = jumpTarget  (validated SSH target for first-hop jump host M)
#   $2 = destTarget  (validated SSH target for second-hop destination D)
#   $3 = remoteCmd   (opaque shell line supplied by herdr-core)
#
# Design guarantees:
# - Strict target allowlist & port range check (1..65535); rejects option/shell injection.
# - Explicit `-p <port>` extraction for non-URI `user@host:port` / `host:port` targets.
# - Byte-clean bidirectional pipe (`-T -e none`, `BatchMode=yes`, no agent/X11 forwarding).
# - Silent discovery of a live SSH_AUTH_SOCK on jump host M when sshd lacks launchd env.
# - Process replacement (`exec`) on both hops for clean signal & EOF propagation.

set -eu
PATH="/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin:${PATH:-}"
export PATH

if [ "$#" -ne 3 ]; then
  echo "relay-ssh: expected 3 arguments (<jump> <dest> <remote-cmd>)" >&2
  exit 64
fi

JUMP_RAW="$1"
DEST_RAW="$2"
REMOTE_CMD="$3"

sh_quote() {
  # Wrap arbitrary text in POSIX single quotes, escaping internal single quotes.
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Validate and split an SSH target into:
#   PARSED_HOST (single non-option ssh destination or ssh:// URI)
#   PARSED_PORT (empty or numeric 1..65535)
parse_ssh_target() {
  raw="$1"
  PARSED_HOST=""
  PARSED_PORT=""

  case "$raw" in
    ""|-*)
      echo "relay-ssh: invalid empty or option-like target" >&2
      return 1
      ;;
    *[!A-Za-z0-9._:@/\[\]-]*)
      echo "relay-ssh: disallowed characters in target" >&2
      return 1
      ;;
  esac

  case "$raw" in
    ssh://*)
      # ssh://[user@]host[:port] — OpenSSH handles URI port natively
      rest="${raw#ssh://}"
      case "$rest" in
        ""|-*|*/*)
          echo "relay-ssh: malformed ssh:// URI" >&2
          return 1
          ;;
      esac
      PARSED_HOST="$raw"
      return 0
      ;;
    */*)
      echo "relay-ssh: slash not allowed outside ssh:// URI" >&2
      return 1
      ;;
  esac

  # Check optional :port suffix (handling [ipv6]:port and [user@]host:port)
  user_part=""
  host_port="$raw"
  case "$raw" in
    *@*)
      user_part="${raw%%@*}@"
      host_port="${raw#*@}"
      case "$host_port" in
        ""|*@*)
          echo "relay-ssh: malformed user@host target" >&2
          return 1
          ;;
      esac
      ;;
  esac

  case "$host_port" in
    \[*\]:*)
      bracket_host="${host_port%\]:*}]"
      port_part="${host_port##*\]:}"
      host_only="${bracket_host#\[}"
      host_only="${host_only%\]}"
      ;;
    \[*\])
      host_only="${host_port#\[}"
      host_only="${host_only%\]}"
      port_part=""
      ;;
    *:*)
      # Only treat single colon as host:port; multiple colons without brackets = bare IPv6
      prefix="${host_port%:*}"
      suffix="${host_port##*:}"
      case "$prefix" in
        *:*)
          host_only="$host_port"
          port_part=""
          ;;
        *)
          host_only="$prefix"
          port_part="$suffix"
          ;;
      esac
      ;;
    *)
      host_only="$host_port"
      port_part=""
      ;;
  esac

  case "$host_only" in
    ""|-*)
      echo "relay-ssh: invalid hostname" >&2
      return 1
      ;;
  esac

  if [ -n "$port_part" ]; then
    case "$port_part" in
      *[!0-9]*|"")
        echo "relay-ssh: non-numeric port" >&2
        return 1
        ;;
    esac
    if [ "$port_part" -lt 1 ] || [ "$port_part" -gt 65535 ]; then
      echo "relay-ssh: port out of range (1..65535)" >&2
      return 1
    fi
    PARSED_PORT="$port_part"
  fi

  PARSED_HOST="${user_part}${host_only}"
  return 0
}

parse_ssh_target "$JUMP_RAW"
JUMP_HOST="$PARSED_HOST"
JUMP_PORT="$PARSED_PORT"

parse_ssh_target "$DEST_RAW"
DEST_HOST="$PARSED_HOST"
DEST_PORT="$PARSED_PORT"

Q_DEST="$(sh_quote "$DEST_HOST")"
Q_CMD="$(sh_quote "$REMOTE_CMD")"

INNER_PORT_ARG=""
if [ -n "$DEST_PORT" ]; then
  INNER_PORT_ARG="-p ${DEST_PORT} "
fi

# Inner POSIX script run on jump host M via `/bin/sh -c`.
# All agent probes redirect stdout+stderr to /dev/null so protocol stdout stays pristine.
INNER_SCRIPT="if [ -z \"\${SSH_AUTH_SOCK:-}\" ] || ! ssh-add -l >/dev/null 2>&1; then
  for _s in /var/run/com.apple.launchd.*/Listeners /private/tmp/com.apple.launchd.*/Listeners \"\${XDG_RUNTIME_DIR:-/nonexistent}/ssh-agent.socket\" /tmp/ssh-*/agent.*; do
    if [ -S \"\$_s\" ] && SSH_AUTH_SOCK=\"\$_s\" ssh-add -l >/dev/null 2>&1; then
      export SSH_AUTH_SOCK=\"\$_s\"
      break
    fi
  done
fi
exec ssh -T -e none -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ForwardAgent=no -o ForwardX11=no -o ControlMaster=no -o ControlPath=none ${INNER_PORT_ARG}-- ${Q_DEST} ${Q_CMD}"

OUTER_CMD="exec /bin/sh -c $(sh_quote "$INNER_SCRIPT")"

if [ -n "$JUMP_PORT" ]; then
  exec ssh -T -e none \
    -o BatchMode=yes \
    -o ConnectTimeout=10 \
    -o ServerAliveInterval=15 \
    -o ServerAliveCountMax=4 \
    -o ForwardAgent=no \
    -o ForwardX11=no \
    -o ControlMaster=no \
    -o ControlPath=none \
    -p "$JUMP_PORT" \
    -- "$JUMP_HOST" "$OUTER_CMD"
else
  exec ssh -T -e none \
    -o BatchMode=yes \
    -o ConnectTimeout=10 \
    -o ServerAliveInterval=15 \
    -o ServerAliveCountMax=4 \
    -o ForwardAgent=no \
    -o ForwardX11=no \
    -o ControlMaster=no \
    -o ControlPath=none \
    -- "$JUMP_HOST" "$OUTER_CMD"
fi
