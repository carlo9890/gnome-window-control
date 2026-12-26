#!/usr/bin/env bash
#
# install-wctl.sh - Install wctl to ~/.local/bin. Run with --help for usage.
#
# Offline run, after a change to this script: use the stubs that the header of
# scripts/release.sh describes, and set HOME to a scratch directory. For
# --download, the curl stub (or wget with -O -) prints a runnable wctl for the
# wctl URL and its sha256sum line for the wctl.sha256 URL. To stand in for the
# snap curl, exit 23 when -o names a file. wget is called only when no curl is
# on PATH: to test that path, stub wget and leave curl off PATH.
#

# One brace group around the whole script: bash parses all of it before it runs
# a line, so a download that curl ... | bash cuts short is a syntax error, not a
# partial run.
{
set -euo pipefail

usage() {
    cat << 'EOF'
Usage: install-wctl.sh [--local | --download | --help]

Install wctl to ~/.local/bin.

  (no argument)  Install a local build if there is one, else download
  --local        Force local install (builds cli/ if needed)
  --download     Force download from GitHub releases
  -h, --help     Show this help

Piped into bash (curl ... | bash), the script always downloads.

WCTL_VERSION selects the release to download: a tag (vN) or latest. The
default is latest; the copy attached to a release defaults to that release.
The download is checked against the release's wctl.sha256 before it replaces
an installed wctl. Releases up to v16 have no wctl.sha256, so the script
cannot install them.

wctl is a statically linked binary. The published asset is x86_64 only; on any
other architecture, build it from source with --local.
EOF
}

# Colors for output (disabled if not a tty)
if [[ -t 1 ]]; then
    GREEN='\033[32m'
    YELLOW='\033[33m'
    RED='\033[31m'
    RESET='\033[0m'
else
    GREEN=''
    YELLOW=''
    RED=''
    RESET=''
fi

MODE="auto"
if [[ $# -gt 1 ]]; then
    echo -e "${RED}Error:${RESET} unexpected argument: $2" >&2
    usage >&2
    exit 2
fi
case "${1:-}" in
    --local) MODE="local" ;;
    --download) MODE="download" ;;
    -h|--help) usage; exit 0 ;;
    "") ;;
    *)
        echo -e "${RED}Error:${RESET} unknown argument: $1" >&2
        usage >&2
        exit 2
        ;;
esac

# Piped into bash there is no script file, so there is no checkout to install
# from. The current directory is not a fallback: piped from inside a checkout,
# it would install a stale local build.
if [[ -f "${BASH_SOURCE[0]:-}" ]]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    LOCAL_BINARY="$SCRIPT_DIR/cli/target/release/wctl"
else
    SCRIPT_DIR=""
    LOCAL_BINARY=""
fi

INSTALL_DIR="$HOME/.local/bin"
GITHUB_REPO="carlo9890/gnome-window-control"
WCTL_VERSION="${WCTL_VERSION:-latest}"
if [[ "$WCTL_VERSION" == "latest" ]]; then
    RELEASE_URL="https://github.com/$GITHUB_REPO/releases/latest/download"
else
    RELEASE_URL="https://github.com/$GITHUB_REPO/releases/download/$WCTL_VERSION"
fi

echo "Installing wctl..."

if [[ ! -d "$INSTALL_DIR" ]]; then
    echo "Creating $INSTALL_DIR..."
    mkdir -p "$INSTALL_DIR"
fi

# Build the binary from the checkout. The Rust toolchain is pinned in
# .mise.toml, so the build goes through mise.
build_local() {
    if [[ ! -f "$SCRIPT_DIR/cli/Cargo.toml" ]]; then
        echo -e "${RED}Error:${RESET} no wctl source at $SCRIPT_DIR/cli" >&2
        echo "Run this script from a checkout of the repository, or use --download." >&2
        exit 1
    fi

    if ! command -v mise &> /dev/null; then
        echo -e "${RED}Error:${RESET} mise is not installed; it provides the pinned Rust toolchain." >&2
        echo "Install it from https://mise.jdx.dev, or use --download." >&2
        exit 1
    fi

    echo "Building wctl from source..."
    (cd "$SCRIPT_DIR" && mise run build)
}

# fetch <url>: the download on stdout. The caller's shell opens the file: curl
# from the snap store may not create one under a hidden folder such as ~/.local.
fetch() {
    if command -v curl &> /dev/null; then
        curl -fsSL "$1"
    else
        wget -q "$1" -O -
    fi
}

if [[ "$MODE" == "local" ]]; then
    if [[ -z "$SCRIPT_DIR" ]]; then
        echo -e "${RED}Error:${RESET} --local needs the script run from a checkout, not piped into bash." >&2
        exit 1
    fi
    [[ -f "$LOCAL_BINARY" ]] || build_local
    if [[ -f "$LOCAL_BINARY" ]]; then
        WCTL_SOURCE="$LOCAL_BINARY"
    else
        echo -e "${RED}Error:${RESET} wctl not found at $LOCAL_BINARY after building" >&2
        exit 1
    fi
elif [[ "$MODE" == "download" ]]; then
    WCTL_SOURCE="download"
else
    if [[ -f "$LOCAL_BINARY" ]]; then
        WCTL_SOURCE="$LOCAL_BINARY"
    else
        WCTL_SOURCE="download"
    fi
fi

if [[ "$WCTL_SOURCE" == "download" ]]; then
    # The published asset is a static x86_64 binary; nothing else is built yet.
    arch=$(uname -m)
    if [[ "$arch" != "x86_64" ]]; then
        echo -e "${RED}Error:${RESET} no published wctl binary for $arch (x86_64 only)." >&2
        echo "Build it from a checkout instead: ./install-wctl.sh --local" >&2
        exit 1
    fi

    if ! command -v curl &> /dev/null && ! command -v wget &> /dev/null; then
        echo -e "${RED}Error:${RESET} Neither curl nor wget found. Please install one of them." >&2
        exit 1
    fi

    echo "Downloading wctl from GitHub releases ($WCTL_VERSION)..."

    # The download replaces an installed wctl only once it is known good, so a
    # failed, cut-off or wrong download leaves a working install in place.
    tmp=$(mktemp -p "$INSTALL_DIR" .wctl.XXXXXX)
    trap 'rm -f "$tmp"' EXIT

    if ! fetch "$RELEASE_URL/wctl" > "$tmp"; then
        echo -e "${RED}Error:${RESET} Failed to download wctl from $RELEASE_URL" >&2
        echo "Check your internet connection or try: curl -fsSL $RELEASE_URL/wctl" >&2
        exit 1
    fi
    if ! checksum=$(fetch "$RELEASE_URL/wctl.sha256"); then
        echo -e "${RED}Error:${RESET} Failed to download $RELEASE_URL/wctl.sha256" >&2
        echo "Releases up to v16 have no wctl.sha256; set WCTL_VERSION to a later one." >&2
        exit 1
    fi

    expected=${checksum%% *}
    actual=$(sha256sum "$tmp")
    actual=${actual%% *}
    if [[ "$actual" != "$expected" ]]; then
        echo -e "${RED}Error:${RESET} the downloaded wctl does not match $RELEASE_URL/wctl.sha256" >&2
        echo "  expected: $expected" >&2
        echo "  got:      $actual" >&2
        exit 1
    fi

    chmod 755 "$tmp"
    if ! "$tmp" --version > /dev/null; then
        echo -e "${RED}Error:${RESET} the downloaded wctl does not run" >&2
        exit 1
    fi

    mv -f "$tmp" "$INSTALL_DIR/wctl"
    echo -e "${GREEN}Downloaded wctl from GitHub${RESET}"
else
    echo "Copying wctl from $WCTL_SOURCE..."
    # install replaces the file instead of writing into it, which a running
    # wctl refuses (Text file busy).
    install -m 755 "$WCTL_SOURCE" "$INSTALL_DIR/wctl"
fi

echo -e "${GREEN}Successfully installed wctl to $INSTALL_DIR/wctl${RESET}"

if [[ ":$PATH:" != *":$INSTALL_DIR:"* ]]; then
    echo ""
    echo -e "${YELLOW}Warning:${RESET} $INSTALL_DIR is not in your PATH."
    echo ""
    echo "Add it by adding this line to your ~/.bashrc or ~/.zshrc:"
    echo ""
    echo "    export PATH=\"\$HOME/.local/bin:\$PATH\""
    echo ""
    echo "Then restart your shell or run:"
    echo ""
    echo "    source ~/.bashrc  # or source ~/.zshrc"
else
    echo ""
    echo "Run 'wctl --help' to get started."
fi
}
