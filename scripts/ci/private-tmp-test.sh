#!/usr/bin/env bash
set -euo pipefail

# Private mounts need root, which the regular test run does not have. `sudo` drops PATH, and with it the Nix shell.
sudo env "PATH=$PATH" bun run test:private-tmp
