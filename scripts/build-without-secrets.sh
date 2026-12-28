#!/bin/sh
set -eu

# Next imports the auth config during page collection. These values live only
# in the build process. The running server must supply its own credentials.
export BETTER_AUTH_URL="${NEXT_PUBLIC_APP_URL:?Missing NEXT_PUBLIC_APP_URL}"
BETTER_AUTH_SECRET=$(bun -e 'console.log(crypto.randomUUID() + crypto.randomUUID())')
export BETTER_AUTH_SECRET
export DISCORD_CLIENT_ID=build-only DISCORD_CLIENT_SECRET=build-only
export GOOGLE_CLIENT_ID=build-only GOOGLE_CLIENT_SECRET=build-only

exec bun run build
