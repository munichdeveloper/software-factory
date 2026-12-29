# Ephemeral self-hosted GitHub Actions runner of the Factory's fallback pool (software-factory#110).
# The official runner image; the broker hands each runner a just-in-time configuration for one job through the
# runner's slot volume (/jit), so the runner holds no GitHub or broker credential of its own.
# Image versions here and in operations/runner-pool/compose.yaml are raised by Dependabot and merged by
# .github/workflows/runner-updates.yml: GitHub stops giving jobs to a runner that is 30 days behind a release.
FROM mirror.gcr.io/library/docker:29.10.2-dind@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c AS docker
FROM ghcr.io/actions/actions-runner:2.339.1@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f
USER root
# The tools hosted Ubuntu runners have and the Factory's workflows use (jq, zip, git and docker are in the base image).
# Fonts: tests that draw text onto images (canvas, browsers) render nothing without a system font.
# openssh-client: Factory deploy jobs reach the deploy host over SSH.
# iptables: the Factory's coding job (Harness) limits the egress of its coding account with owner rules.
# postgresql-client: psql, as on hosted runners (business-os-admin's on-page crawler writes its claim with it).
RUN apt-get update && apt-get install -y --no-install-recommends jq zip unzip xz-utils ca-certificates curl \
  fontconfig fonts-dejavu-core fonts-liberation openssh-client iptables postgresql-client \
  && rm -rf /var/lib/apt/lists/*
# Google Chrome, as on hosted Ubuntu runners: browser tests select it there (Playwright `channel: chrome`), and its
# dependencies are the system libraries Playwright's own Chromium needs. Independent validation cannot install either,
# its account has no sudo. Google publishes neither a fixed-version download nor a Linux build for arm64.
RUN if [ "$(dpkg --print-architecture)" = amd64 ]; then \
    curl -fsSL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get update && apt-get install -y --no-install-recommends /tmp/chrome.deb \
    && rm -rf /tmp/chrome.deb /var/lib/apt/lists/*; fi
# The runner image's docker CLI has no plugins; compose and buildx come from the same Docker release as the slot daemons.
COPY --from=docker \
  /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/lib/docker/cli-plugins/
# Marks this image as the Factory's ephemeral pool, so independent validation accepts it like a fresh hosted runner (#131).
RUN printf 'software-factory ephemeral runner pool\n' > /etc/sf-runner-pool && chmod 0444 /etc/sf-runner-pool
COPY operations/runner/entrypoint.sh /usr/local/bin/sf-runner
RUN chmod 0755 /usr/local/bin/sf-runner
ENTRYPOINT ["/usr/local/bin/sf-runner"]
