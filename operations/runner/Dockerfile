# Ephemeral self-hosted GitHub Actions runner of the Factory's fallback pool (software-factory#110).
# The official runner image; the broker hands each runner a just-in-time configuration for one job through the
# runner's slot volume (/jit), so the runner holds no GitHub or broker credential of its own.
FROM ghcr.io/actions/actions-runner:2.338.1@sha256:e275409999c37162649aa050ca573f03eab2eabcb3a1e7fcc47548de6b4f9690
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
COPY --from=mirror.gcr.io/library/docker:29.9.3-dind@sha256:7bf70dcb85c822e3fa6f2d332143e474b99147b9d7b39102b0cfe8b04a7dd61b \
  /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/lib/docker/cli-plugins/
# Marks this image as the Factory's ephemeral pool, so independent validation accepts it like a fresh hosted runner (#131).
RUN printf 'software-factory ephemeral runner pool\n' > /etc/sf-runner-pool && chmod 0444 /etc/sf-runner-pool
COPY operations/runner/entrypoint.sh /usr/local/bin/sf-runner
RUN chmod 0755 /usr/local/bin/sf-runner
ENTRYPOINT ["/usr/local/bin/sf-runner"]
